"""邮箱验证码 / 邮箱+密码+2FA 批量登录导入。

对齐 reelgraph-studio 平台层的 /admin/credential-imports 契约：
  POST /admin/credential-imports              {mode, raw}  -> 创建内存任务
  GET  /admin/credential-imports/{jobId}                   -> 查询任务与每项状态
  POST /admin/credential-imports/{jobId}/code  {index, code}-> 提交 6 位验证码

设计边界：
  - 密码、2FA 链接、验证码、Cookie 仅存内存，绝不落库、不写日志、不回显；
    对外状态只暴露 email（作账号标签）、state、error、account_id 等非敏感字段。
  - 每个邮箱在独立浏览器上下文中登录，成功后读回 Cookie 写入账号池，
    之后由网关账号池统一轮询。
  - 登录页 DOM 选择器可通过环境变量覆盖，并提供启发式兜底；
    因 muse.ai 前端可能改版，实际使用前需在网络可达的环境校准一次。
"""
from __future__ import annotations

import json
import logging
import os
import re
import threading
import time
import uuid

import inbox_poller

log = logging.getLogger("muse2api.credential_import")

EMAIL_RE = re.compile(r"^[^@\s]+@[^@\s]+\.[^@\s]+$")
MAX_BATCH = 50
CODE_TIMEOUT = 300          # 等待人工提交验证码的秒数
STEP_TIMEOUT = 45           # 每个浏览器步骤的超时
LOGIN_WAIT = 90             # 等待登录进入主界面的秒数
POLL_INTERVAL = 0.25

# 可配置选择器（留空则走启发式）
SEL_EMAIL = os.environ.get("MUSE2API_LOGIN_EMAIL_SELECTOR", "").strip()
SEL_CODE = os.environ.get("MUSE2API_LOGIN_CODE_SELECTOR", "").strip()
SEL_PASSWORD = os.environ.get("MUSE2API_LOGIN_PASSWORD_SELECTOR", "").strip()
SEL_SUBMIT = os.environ.get("MUSE2API_LOGIN_SUBMIT_SELECTOR", "").strip()
LOGIN_URL = os.environ.get("MUSE2API_LOGIN_URL", "https://muse.ai/").strip()


def parse_rows(mode: str, raw: str) -> list[dict]:
    """解析批量文本，返回内部账号条目（含敏感字段）。"""
    lines = [ln.strip() for ln in (raw or "").splitlines()]
    lines = [ln for ln in lines if ln and not ln.startswith("#")]
    if not lines:
        raise ValueError("导入内容为空")
    if len(lines) > MAX_BATCH:
        raise ValueError(f"每批最多导入 {MAX_BATCH} 个账号")
    seen, out = set(), []
    for i, line in enumerate(lines, 1):
        if mode == "email_code":
            # 每行一个邮箱；可选 ----收件链接（发号平台给的验证码收取地址，含 {email} 占位）
            parts = [p.strip() for p in re.split(r"-{3,}", line)]
            if len(parts) > 2:
                raise ValueError(f"第 {i} 行格式应为：邮箱 或 邮箱----收件链接")
            email = parts[0]
            extra = parts[1] if len(parts) == 2 else ""
            inbox_url, inbox_password = "", ""
            if extra.startswith(("http://", "https://")):
                inbox_url = extra
            elif extra:
                # 发号平台给的「取件站点」账密：邮箱----取件站密码
                if len(extra) > 128:
                    raise ValueError(f"第 {i} 行取件站密码过长")
                inbox_password = extra
            if not EMAIL_RE.match(email) or len(email) > 254:
                raise ValueError(f"第 {i} 行邮箱格式不正确")
            key = email.lower()
            if key in seen:
                raise ValueError(f"第 {i} 行邮箱重复")
            seen.add(key)
            out.append({"email": email, "password": "", "otp_url": "",
                        "inbox_url": inbox_url, "inbox_password": inbox_password})
        elif mode == "password_totp":
            parts = [p.strip() for p in re.split(r"-{3,}", line)]
            if len(parts) != 3:
                raise ValueError(f"第 {i} 行格式应为：邮箱----密码----2FA链接")
            email, password, otp_url = parts
            if not EMAIL_RE.match(email) or len(email) > 254:
                raise ValueError(f"第 {i} 行邮箱格式不正确")
            if not password or len(password) > 512:
                raise ValueError(f"第 {i} 行密码为空或过长")
            if not otp_url.startswith("https://2fa.live/tok/"):
                raise ValueError(f"第 {i} 行 2FA 链接须为 https://2fa.live/tok/...")
            key = email.lower()
            if key in seen:
                raise ValueError(f"第 {i} 行邮箱重复")
            seen.add(key)
            out.append({"email": email, "password": password, "otp_url": otp_url,
                        "inbox_url": ""})
        else:
            raise ValueError("不支持的导入方式，仅支持 email_code / password_totp")
    return out


# ---------------- 浏览器表单辅助（JS 注入，兼容 React 受控组件） ----------------

def _fill_js(selector: str, value: str, heuristic: str) -> str:
    """生成在页面里定位并填入输入框的 JS；返回 'ok' 或错误原因。"""
    return """(function(){
        var sel = %s, heuristic = %s, val = %s;
        var el = null;
        if (sel) { try { el = document.querySelector(sel); } catch(e) {} }
        if (!el && heuristic) {
            var list = [...document.querySelectorAll('input')]
                .filter(function(x){ return x.offsetParent !== null; });
            el = list.find(function(x){ return eval(heuristic); }) || null;
        }
        if (!el) return 'no-input';
        el.focus();
        var proto = el.tagName === 'TEXTAREA' ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
        var setter = Object.getOwnPropertyDescriptor(proto, 'value').set;
        setter.call(el, val);
        el.dispatchEvent(new Event('input', {bubbles:true}));
        el.dispatchEvent(new Event('change', {bubbles:true}));
        return 'ok';
    })()""" % (json.dumps(selector), json.dumps(heuristic), json.dumps(value))


EMAIL_HEURISTIC = (
    "/email|邮箱|mail/i.test(x.type||'') || "
    "/email|邮箱|mail|account|账号/i.test(x.placeholder||'') || "
    "/email|邮箱|mail/i.test(x.name||'') || "
    "/email|邮箱|mail/i.test(x.getAttribute('aria-label')||'')"
)
PASSWORD_HEURISTIC = (
    "x.type === 'password' || /password|密码/i.test(x.placeholder||'') || "
    "/password|密码/i.test(x.name||'')"
)
CODE_HEURISTIC = (
    "(x.inputMode === 'numeric' || /6|one.?time|code|otp|验证码|verification/i.test(x.placeholder||'') || "
    "/code|otp|verification/i.test(x.name||'') || /code|otp|验证码/i.test(x.getAttribute('aria-label')||'')) "
    "&& x.type !== 'email' && x.type !== 'password'"
)
SUBMIT_HEURISTIC = (
    "/继续|发送|登录|验证|sign in|log in|continue|send|submit|verify/i.test(x.innerText||'') || "
    "/continue|send|submit|verify|login|signin/i.test(x.getAttribute('aria-label')||'') || "
    "/continue|send|submit|verify|login|signin/i.test(x.getAttribute('data-testid')||'')"
)


def _click_submit_js(selector: str) -> str:
    return """(function(){
        var sel = %s;
        var list = [...document.querySelectorAll('button,[role=button],input[type=submit]')]
            .filter(function(x){ return x.offsetParent !== null; });
        var el = null;
        if (sel) { try { el = document.querySelector(sel); } catch(e) {} }
        // 优先显式 type=submit 的提交按钮，避免误点导航上的「登录」等文本相近按钮。
        if (!el) {
            el = list.find(function(x){ return x.type === 'submit' && !x.disabled; }) || null;
        }
        if (!el) {
            el = list.find(function(x){ return %s; }) || null;
        }
        if (!el) return 'no-button';
        if (el.disabled) return 'disabled';
        el.click();
        return 'clicked';
    })()""" % (json.dumps(selector), SUBMIT_HEURISTIC)


def _page_text(page) -> str:
    try:
        return str(page.js("document.body ? document.body.innerText.slice(0,1500) : ''") or "")
    except Exception:
        return ""


def _wait_for(page, predicate_js: str, timeout: float = STEP_TIMEOUT) -> bool:
    deadline = time.time() + timeout
    while time.time() < deadline:
        try:
            if page.js(predicate_js):
                return True
        except Exception:
            pass
        time.sleep(POLL_INTERVAL)
    return False


class CredentialImportManager:
    """内存任务管理器：一个 job 对应一批邮箱，后台串行驱动浏览器登录。"""

    def __init__(self, engine, store, cfg):
        self.engine = engine
        self.store = store
        self.cfg = cfg
        self._jobs: dict[str, dict] = {}
        self._secrets: dict[str, list[dict]] = {}      # 仅内存
        self._code_events: dict[tuple[str, int], threading.Event] = {}
        self._code_values: dict[tuple[str, int], str] = {}
        self._lock = threading.Lock()
        self._worker = threading.Thread(target=self._loop, name="credential-import", daemon=True)
        self._queue: list[str] = []
        self._wake = threading.Event()
        self._worker.start()

    # ---------- 对外接口 ----------
    def start(self, mode: str, raw: str) -> dict:
        rows = parse_rows(mode, raw)
        job_id = "ci_" + uuid.uuid4().hex[:14]
        items = [
            {"index": i, "email": r["email"], "state": "pending", "error": "",
             "account_id": "", "auto_inbox": bool(r.get("inbox_url") or r.get("inbox_password")
                                                or inbox_poller.enabled())}
            for i, r in enumerate(rows)
        ]
        with self._lock:
            self._jobs[job_id] = {
                "id": job_id, "mode": mode, "status": "running",
                "total": len(items), "created_at": int(time.time()),
                "items": items,
            }
            self._secrets[job_id] = rows
            for i in range(len(rows)):
                self._code_events[(job_id, i)] = threading.Event()
            self._queue.append(job_id)
        self._wake.set()
        return self.status(job_id)

    def status(self, job_id: str) -> dict | None:
        with self._lock:
            job = self._jobs.get(job_id)
            if not job:
                return None
            # 深拷贝对外快照，绝不带出 secrets
            return {
                "id": job["id"], "mode": job["mode"], "status": job["status"],
                "total": job["total"], "created_at": job["created_at"],
                "items": [dict(it) for it in job["items"]],
            }

    def submit_code(self, job_id: str, index: int, code: str) -> dict:
        code = (code or "").strip()
        if not re.fullmatch(r"\d{4,8}", code):
            raise ValueError("验证码必须是 4-8 位数字")
        with self._lock:
            job = self._jobs.get(job_id)
            if not job:
                raise KeyError("任务不存在")
            if index < 0 or index >= job["total"]:
                raise ValueError("索引越界")
            item = job["items"][index]
            if item["state"] != "awaiting_code":
                raise ValueError("该账号当前不在等待验证码状态")
            key = (job_id, index)
            self._code_values[key] = code
            self._code_events[key].set()
        return {"ok": True, "index": index}

    def _set_item(self, job_id: str, index: int, **fields):
        with self._lock:
            job = self._jobs.get(job_id)
            if not job:
                return
            item = job["items"][index]
            item.update(fields)

    def _refresh_status(self, job_id: str):
        with self._lock:
            job = self._jobs.get(job_id)
            if not job:
                return
            states = [it["state"] for it in job["items"]]
            if all(s in ("ok", "failed", "cancelled") for s in states):
                job["status"] = ("completed" if any(s == "ok" for s in states) else "failed")

    # ---------- 后台队列 ----------
    def _loop(self):
        while True:
            self._wake.wait()
            self._wake.clear()
            while True:
                with self._lock:
                    if not self._queue:
                        break
                    job_id = self._queue.pop(0)
                try:
                    self._run_job(job_id)
                except Exception as exc:  # noqa: BLE001
                    log.warning("凭证导入任务 %s 异常: %s", job_id, type(exc).__name__)
                    with self._lock:
                        job = self._jobs.get(job_id)
                        if job:
                            for it in job["items"]:
                                if it["state"] in ("pending", "awaiting_code", "running"):
                                    it["state"] = "failed"
                                    it["error"] = "任务异常中断"
                            job["status"] = "failed"
                finally:
                    self._refresh_status(job_id)

    def _run_job(self, job_id: str):
        with self._lock:
            rows = self._secrets.get(job_id) or []
            mode = self._jobs[job_id]["mode"]
        for idx, row in enumerate(rows):
            key = (job_id, idx)
            try:
                self._login_one(job_id, idx, row, mode, key)
            except Exception as exc:  # noqa: BLE001
                # 只记异常类型与简短分类，不记任何凭据内容
                msg = str(exc)
                if any(p and p in msg for p in (row.get("password"), row.get("inbox_password"))):
                    msg = "登录失败"
                self._set_item(job_id, idx, state="failed", error=(msg or "登录失败")[:200])
            finally:
                self._code_events.pop(key, None)
                self._code_values.pop(key, None)
        with self._lock:
            self._secrets.pop(job_id, None)   # 任务结束即清空内存凭据

    def _auto_code(self, job_id: str, idx: int, email: str, inbox_url: str,
                   inbox_password: str = ""):
        """后台从收件地址/取件站取码并复用人工提交通道；与人工提交谁先到谁生效。"""
        try:
            code = inbox_poller.fetch_code(email, inbox_url=inbox_url or None,
                                           password=inbox_password or None,
                                           not_before=time.time())
        except Exception as exc:  # noqa: BLE001
            log.info("自动取码异常: %s", type(exc).__name__)
            return
        if not code:
            return
        try:
            self.submit_code(job_id, idx, code)
            log.info("自动取码已提交（索引 %s）", idx)
        except (ValueError, KeyError):
            # 人工已提交 / 任务已结束，忽略
            pass

    def _login_one(self, job_id: str, idx: int, row: dict, mode: str, key):
        self._set_item(job_id, idx, state="running")
        engine = self.engine
        engine.start()
        page = engine._open_page()
        old_page = engine.page
        engine.page = page
        try:
            page.send("Page.navigate", {"url": LOGIN_URL})
            if not _wait_for(page, "document.readyState === 'complete'", timeout=STEP_TIMEOUT):
                raise RuntimeError("登录页加载超时，请检查本机能否访问 muse.ai")
            log.info("凭证导入步骤: 登录页 ready")

            # 1) 若首页未直接显示邮箱框，尝试点击登录/注册入口
            has_email = _wait_for(page,
                "!!([...document.querySelectorAll('input')].some(function(x){return x.offsetParent!==null && (%s);}))"
                % EMAIL_HEURISTIC, timeout=8)
            log.info("凭证导入步骤: has_email=%s", has_email)
            if not has_email:
                r = page.js(_click_submit_js(""))
                log.info("凭证导入步骤: 入口点击=%s", r)
                if r == "clicked":
                    _wait_for(page,
                        "!!([...document.querySelectorAll('input')].some(function(x){return x.offsetParent!==null && (%s);}))"
                        % EMAIL_HEURISTIC, timeout=STEP_TIMEOUT)

            # 2) 填邮箱
            r = page.js(_fill_js(SEL_EMAIL, row["email"], EMAIL_HEURISTIC))
            log.info("凭证导入步骤: 填邮箱=%s", r)
            if r != "ok":
                raise RuntimeError("未找到邮箱输入框（可在 .env 配置 MUSE2API_LOGIN_EMAIL_SELECTOR）")
            # React 受控组件：提交按钮在邮箱校验通过前是 disabled，
            # 必须等待其启用后再点，否则会误落到导航按钮上。
            enabled = _wait_for(page,
                "!!([...document.querySelectorAll('button[type=submit]')].some("
                "function(x){return x.offsetParent!==null && !x.disabled;}))",
                timeout=8)
            log.info("凭证导入步骤: 提交按钮可用=%s", enabled)
            click_result = page.js(_click_submit_js(SEL_SUBMIT))
            log.info("凭证导入步骤: 提交点击=%s", click_result)

            # 3) password_totp 模式：填密码
            if mode == "password_totp":
                if not _wait_for(page,
                    "!!([...document.querySelectorAll('input')].some(function(x){return x.offsetParent!==null && (%s);}))"
                    % PASSWORD_HEURISTIC, timeout=STEP_TIMEOUT):
                    raise RuntimeError("未找到密码输入框")
                r = page.js(_fill_js(SEL_PASSWORD, row["password"], PASSWORD_HEURISTIC))
                if r != "ok":
                    raise RuntimeError("密码填入失败")
                page.js(_click_submit_js(SEL_SUBMIT))

            # 4) 等待验证码输入框，进入 awaiting_code
            got_code_box = _wait_for(page,
                "!!([...document.querySelectorAll('input')].some(function(x){return x.offsetParent!==null && (%s);}))"
                % CODE_HEURISTIC, timeout=STEP_TIMEOUT)
            if not got_code_box:
                body = _page_text(page)
                if _wait_ws_ready(page, timeout=5):
                    raise RuntimeError("账号似乎已直接登录，无需验证码")
                raise RuntimeError("未出现验证码输入框（页面：%s）" % body[:80].replace("\n", " "))

            self._set_item(job_id, idx, state="awaiting_code")
            inbox_url = row.get("inbox_url") or ""
            inbox_password = row.get("inbox_password") or ""
            if inbox_url or inbox_password or inbox_poller.enabled():
                threading.Thread(target=self._auto_code,
                                 args=(job_id, idx, row["email"], inbox_url, inbox_password),
                                 name="cred-auto-code", daemon=True).start()
            ev = self._code_events[key]
            ev.wait(timeout=CODE_TIMEOUT)
            code = self._code_values.get(key, "")
            if not code:
                self._set_item(job_id, idx, state="failed", error="等待验证码超时")
                return
            self._set_item(job_id, idx, state="running")

            r = page.js(_fill_js(SEL_CODE, code, CODE_HEURISTIC))
            if r != "ok":
                raise RuntimeError("验证码填入失败")
            page.js(_click_submit_js(SEL_SUBMIT))

            # 5) 等待进入聊天主界面（textarea 就绪且非 Connecting）
            if not _wait_ws_ready(page, timeout=LOGIN_WAIT):
                raise RuntimeError("提交验证码后未进入主界面，验证码可能错误或已过期")
            cookies = engine.read_cookies()
            if not cookies or not any(c.get("value") for c in cookies.values() if isinstance(c, dict)):
                raise RuntimeError("登录成功但未读到 Cookie")
            cookie_vals = {
                k: (v.get("value", "") if isinstance(v, dict) else str(v))
                for k, v in cookies.items() if k
            }
            expires = {
                k: int(v.get("expires", -1))
                for k, v in cookies.items() if isinstance(v, dict) and k
            }
            acc = self.store.add_account(cookie_vals, row["email"], cookies_exp=expires)
            self._set_item(job_id, idx, state="ok", account_id=acc.get("id", ""))
        finally:
            engine.page = old_page
            try:
                engine._close_page()
            except Exception:
                pass


def _wait_ws_ready(page, timeout: float = 15.0) -> bool:
    """复用引擎的登录成功判定：textarea 就绪、hydration 完成、非 Connecting。"""
    return _wait_for(page, """(function(){
        if (document.readyState !== 'complete') return false;
        var ta = document.querySelector('textarea');
        if (!ta || ta.disabled) return false;
        var h = document.querySelector('[data-hatch-shell-hydration-state]');
        if (h && h.getAttribute('data-hatch-shell-hydration-state') !== 'hydrated') return false;
        var b = document.body ? (document.body.innerText || '') : '';
        if (b.indexOf('Connecting...') !== -1) return false;
        return true;
    })()""", timeout=timeout)
