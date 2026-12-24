import express, { type Express, type Request, type Response } from "express";

export function getMusePythonBaseUrl(): string {
    const raw = process.env.MUSE_PY_BASE_URL?.trim();
    if (raw) return raw.replace(/\/+$/, "");
    const port = process.env.MUSE_PY_PORT?.trim() || "18765";
    return `http://127.0.0.1:${port}`;
}

async function forwardToPython(
    req: Request,
    res: Response,
    targetPath: string,
    options?: { rewriteConsoleHtml?: boolean },
) {
    const baseUrl = getMusePythonBaseUrl();
    const qs = req.url.includes("?") ? req.url.slice(req.url.indexOf("?")) : "";
    const targetUrl = `${baseUrl}${targetPath}${qs}`;

    const headers: Record<string, string> = {};
    if (req.headers["content-type"]) {
        headers["content-type"] = String(req.headers["content-type"]);
    }
    if (req.headers["accept"]) {
        headers["accept"] = String(req.headers["accept"]);
    }

    const method = req.method.toUpperCase();
    let body: BodyInit | undefined;
    if (method !== "GET" && method !== "HEAD") {
        if (Buffer.isBuffer(req.body)) {
            body = req.body.length > 0 ? new Uint8Array(req.body) : undefined;
        } else if (typeof req.body === "string") {
            body = req.body;
        } else if (req.body && typeof req.body === "object") {
            body = JSON.stringify(req.body);
            headers["content-type"] = "application/json";
        }
    }

    try {
        const upstream = await fetch(targetUrl, {
            method,
            headers,
            body,
            signal: AbortSignal.timeout(60_000),
        });

        const contentType = upstream.headers.get("content-type") || "application/octet-stream";
        const disposition = upstream.headers.get("content-disposition");
        res.status(upstream.status);
        res.setHeader("Content-Type", contentType);
        if (disposition) {
            res.setHeader("Content-Disposition", disposition);
        }

        if (options?.rewriteConsoleHtml && contentType.includes("text/html")) {
            let html = await upstream.text();
            // Rewrite P5 index.html root-relative /api/ calls to /py-console/api/ without modifying p5/index.html
            html = html
                .replace(/api\("\/api\//g, 'api("/py-console/api/')
                .replace(/post\("\/api\//g, 'post("/py-console/api/')
                .replace(/post\(`\/api\//g, 'post(`/py-console/api/');
            // Inject a subtle return link to the unified React workstation header
            const backBanner =
                '<div style="background:#131b2e;border-bottom:1px solid #2a3550;padding:8px 24px;font-size:13px;display:flex;justify-content:space-between;align-items:center">' +
                '<span>当前为原生 Python P5 调度台（经统一工作台代理）</span>' +
                '<a href="/" style="color:#e8b34b;text-decoration:none;font-weight:600">← 返回 Muse 无限画布工作台</a>' +
                "</div>";
            html = html.replace("<body>", `<body>${backBanner}`);
            res.send(html);
            return;
        }

        const buf = Buffer.from(await upstream.arrayBuffer());
        res.send(buf);
    } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        res.status(503).json({
            ok: false,
            error: {
                category: "python_backend_unavailable",
                code: "PYTHON_BACKEND_UNAVAILABLE",
                message: `Python 后端桥接服务 (${baseUrl}) 暂不可达：${message}`,
            },
        });
    }
}

export function mountMusePythonBridge(app: Express) {
    // 1. Unified REST API proxy: /api/muse-py/* -> http://127.0.0.1:18765/api/*
    app.use("/api/muse-py", express.raw({ type: "*/*", limit: "30mb" }), (req, res) => {
        const subPath = req.path === "/" ? "" : req.path;
        if (subPath === "/health") {
            return void forwardToPython(req, res, "/api/healthz");
        }
        return void forwardToPython(req, res, `/api${subPath}`);
    });

    // 2. Original Python P5 console proxy: /py-console and /py-console/* -> http://127.0.0.1:18765/*
    app.use("/py-console", express.raw({ type: "*/*", limit: "30mb" }), (req, res) => {
        const subPath = req.path || "/";
        return void forwardToPython(req, res, subPath, {
            rewriteConsoleHtml: subPath === "/" || subPath === "",
        });
    });
}
