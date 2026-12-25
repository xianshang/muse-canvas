import { useEffect, useRef, useState } from "react";
import { Link } from "react-router-dom";
import {
    ChevronDown,
    Cpu,
    ExternalLink,
    FolderKanban,
    GitBranch,
    Maximize2,
    Plus,
    Sparkles,
    Terminal,
    Wrench,
} from "lucide-react";
import { navigationTools } from "../../navigation";
import type { CenterViewMode, OverviewSnapshot, StudioProject } from "./types";

interface StudioTopBarProps {
    projects: StudioProject[];
    activeProjectId: string | null;
    onSelectProject: (projectId: string) => void;
    onCreateProject: () => void;
    centerMode: CenterViewMode;
    onChangeCenterMode: (mode: CenterViewMode) => void;
    overview: OverviewSnapshot | null;
}

export function StudioTopBar({
    projects,
    activeProjectId,
    onSelectProject,
    onCreateProject,
    centerMode,
    onChangeCenterMode,
    overview,
}: StudioTopBarProps) {
    const [toolsOpen, setToolsOpen] = useState(false);
    const [projectMenuOpen, setProjectMenuOpen] = useState(false);
    const toolsRef = useRef<HTMLDivElement | null>(null);
    const projectRef = useRef<HTMLDivElement | null>(null);

    const activeProject = projects.find((p) => p.id === activeProjectId) ?? null;

    useEffect(() => {
        const onPointerDown = (ev: MouseEvent) => {
            if (toolsRef.current && !toolsRef.current.contains(ev.target as Node)) {
                setToolsOpen(false);
            }
            if (projectRef.current && !projectRef.current.contains(ev.target as Node)) {
                setProjectMenuOpen(false);
            }
        };
        const onKeyDown = (ev: KeyboardEvent) => {
            if (ev.key === "Escape") {
                setToolsOpen(false);
                setProjectMenuOpen(false);
            }
        };
        document.addEventListener("mousedown", onPointerDown);
        document.addEventListener("keydown", onKeyDown);
        return () => {
            document.removeEventListener("mousedown", onPointerDown);
            document.removeEventListener("keydown", onKeyDown);
        };
    }, []);

    const providerHealthy = overview?.capabilities?.healthy ?? true;
    const providerLabel = overview?.provider?.name || "Mock 联调引擎";

    return (
        <header className="h-14 shrink-0 border-b border-slate-200/90 bg-white px-4 flex items-center justify-between gap-3 z-30">
            {/* 左侧：品牌 + 当前项目切换 + 新建项目 */}
            <div className="flex items-center gap-3 min-w-0">
                <div className="flex items-center gap-2 shrink-0">
                    <div className="h-8 w-8 rounded-lg bg-gradient-to-br from-indigo-600 to-violet-600 flex items-center justify-center text-white shadow-sm">
                        <Sparkles className="h-4 w-4" />
                    </div>
                    <div className="leading-tight hidden sm:block">
                        <div className="text-[14px] font-semibold tracking-tight text-slate-900">Muse Studio</div>
                        <div className="text-[10px] text-slate-400 font-medium">三栏短剧创作台</div>
                    </div>
                </div>

                <div className="h-5 w-px bg-slate-200 shrink-0" />

                {/* 项目切换器 */}
                <div className="relative" ref={projectRef}>
                    <button
                        type="button"
                        onClick={() => setProjectMenuOpen((v) => !v)}
                        className="flex items-center gap-2 h-8 px-2.5 rounded-lg border border-slate-200 bg-slate-50/80 hover:bg-slate-100/80 text-xs font-medium text-slate-800 max-w-[240px] transition"
                    >
                        <FolderKanban className="h-3.5 w-3.5 text-indigo-600 shrink-0" />
                        <span className="truncate">{activeProject ? activeProject.title : "选择或新建项目"}</span>
                        {activeProject && (
                            <span className="text-[10px] text-slate-400 shrink-0">
                                {activeProject.shotCount ?? 0}镜
                            </span>
                        )}
                        <ChevronDown className="h-3.5 w-3.5 text-slate-400 shrink-0" />
                    </button>

                    {projectMenuOpen && (
                        <div className="absolute left-0 mt-1.5 w-72 rounded-xl border border-slate-200 bg-white shadow-xl p-1.5 z-50">
                            <div className="px-2.5 py-1.5 text-[11px] font-medium text-slate-400 flex items-center justify-between">
                                <span>本地 SQLite 项目 ({projects.length})</span>
                                <span className="text-[10px]">单数据源</span>
                            </div>
                            <div className="max-h-64 overflow-y-auto space-y-0.5">
                                {projects.length === 0 ? (
                                    <div className="px-2.5 py-4 text-center text-xs text-slate-400">
                                        暂无项目，在左侧输入创意或拖入素材即可自动创建
                                    </div>
                                ) : (
                                    projects.map((p) => {
                                        const isCurrent = p.id === activeProjectId;
                                        return (
                                            <button
                                                key={p.id}
                                                type="button"
                                                onClick={() => {
                                                    onSelectProject(p.id);
                                                    setProjectMenuOpen(false);
                                                }}
                                                className={`w-full text-left px-2.5 py-2 rounded-lg text-xs transition flex items-center justify-between gap-2 ${
                                                    isCurrent
                                                        ? "bg-indigo-50 text-indigo-700 font-medium"
                                                        : "text-slate-700 hover:bg-slate-50"
                                                }`}
                                            >
                                                <div className="min-w-0">
                                                    <div className="truncate">{p.title}</div>
                                                    <div className="text-[10px] text-slate-400 truncate mt-0.5">
                                                        {p.aspectRatio} · {p.shotCount ?? 0} 条分镜
                                                    </div>
                                                </div>
                                                {isCurrent && (
                                                    <span className="text-[10px] px-1.5 py-0.5 rounded bg-indigo-100 text-indigo-700 shrink-0">
                                                        当前
                                                    </span>
                                                )}
                                            </button>
                                        );
                                    })
                                )}
                            </div>
                        </div>
                    )}
                </div>

                <button
                    type="button"
                    onClick={onCreateProject}
                    className="h-8 px-2.5 rounded-lg bg-slate-900 hover:bg-slate-800 text-white text-xs font-medium inline-flex items-center gap-1.5 transition shrink-0 shadow-xs"
                >
                    <Plus className="h-3.5 w-3.5" />
                    <span>新建项目</span>
                </button>
            </div>

            {/* 中间：流水线 / 无限画布 视图切换 */}
            <div className="flex items-center rounded-lg bg-slate-100 p-0.5 border border-slate-200/80 shrink-0">
                <button
                    type="button"
                    onClick={() => onChangeCenterMode("pipeline")}
                    className={`h-7 px-3 rounded-md text-xs font-medium inline-flex items-center gap-1.5 transition ${
                        centerMode === "pipeline"
                            ? "bg-white text-slate-900 shadow-xs"
                            : "text-slate-500 hover:text-slate-800"
                    }`}
                >
                    <GitBranch className="h-3.5 w-3.5 text-indigo-600" />
                    <span>流水线</span>
                </button>
                <button
                    type="button"
                    onClick={() => onChangeCenterMode("canvas")}
                    className={`h-7 px-3 rounded-md text-xs font-medium inline-flex items-center gap-1.5 transition ${
                        centerMode === "canvas"
                            ? "bg-white text-slate-900 shadow-xs"
                            : "text-slate-500 hover:text-slate-800"
                    }`}
                >
                    <Maximize2 className="h-3.5 w-3.5 text-violet-600" />
                    <span>无限画布</span>
                </button>
            </div>

            {/* 右侧：Provider 状态药丸 + 单个「高级工具」下拉菜单 */}
            <div className="flex items-center gap-2.5 shrink-0">
                <Link
                    to="/providers"
                    title="点击配置模型适配与 API Key"
                    className="h-8 px-2.5 rounded-full border border-slate-200 bg-slate-50 hover:bg-slate-100 text-xs text-slate-700 inline-flex items-center gap-1.5 transition"
                >
                    <span
                        className={`h-2 w-2 rounded-full ${
                            providerHealthy ? "bg-emerald-500" : "bg-amber-500"
                        }`}
                    />
                    <Cpu className="h-3.5 w-3.5 text-slate-500" />
                    <span className="max-w-[140px] truncate font-medium">{providerLabel}</span>
                    {overview?.ffmpeg?.available && (
                        <span className="hidden lg:inline-block text-[10px] px-1.5 py-0.2 rounded-full bg-emerald-50 text-emerald-700 border border-emerald-200">
                            FFmpeg
                        </span>
                    )}
                </Link>

                <div className="relative" ref={toolsRef}>
                    <button
                        type="button"
                        onClick={() => setToolsOpen((v) => !v)}
                        className={`h-8 px-3 rounded-lg border text-xs font-medium inline-flex items-center gap-1.5 transition ${
                            toolsOpen
                                ? "border-indigo-300 bg-indigo-50 text-indigo-700"
                                : "border-slate-200 bg-white hover:bg-slate-50 text-slate-700"
                        }`}
                    >
                        <Wrench className="h-3.5 w-3.5" />
                        <span>高级工具</span>
                        <ChevronDown className={`h-3.5 w-3.5 transition-transform ${toolsOpen ? "rotate-180" : ""}`} />
                    </button>

                    {toolsOpen && (
                        <div className="absolute right-0 mt-1.5 w-[340px] rounded-xl border border-slate-200 bg-white shadow-xl p-2 z-50">
                            <div className="px-2 py-1 text-[11px] font-medium text-slate-400">
                                全部专业模块（共 12 项 · 原有路由均保持可用）
                            </div>
                            <div className="grid grid-cols-2 gap-1 mt-1">
                                {navigationTools.map((tool) => {
                                    const Icon = tool.icon;
                                    return (
                                        <Link
                                            key={tool.slug}
                                            to={`/${tool.slug}`}
                                            onClick={() => setToolsOpen(false)}
                                            className="flex items-center gap-2 px-2.5 py-2 rounded-lg text-xs text-slate-700 hover:bg-slate-50 hover:text-indigo-700 transition"
                                        >
                                            <Icon className="h-3.5 w-3.5 text-slate-400 shrink-0" />
                                            <span className="truncate font-medium">{tool.label}</span>
                                        </Link>
                                    );
                                })}
                                <a
                                    href="/py-console/"
                                    target="_blank"
                                    rel="noreferrer"
                                    onClick={() => setToolsOpen(false)}
                                    className="flex items-center justify-between gap-2 px-2.5 py-2 rounded-lg text-xs text-indigo-700 bg-indigo-50/60 hover:bg-indigo-100/70 transition"
                                >
                                    <span className="inline-flex items-center gap-2 truncate font-medium">
                                        <Terminal className="h-3.5 w-3.5 shrink-0" />
                                        原生 P5 调度台
                                    </span>
                                    <ExternalLink className="h-3 w-3 shrink-0 opacity-70" />
                                </a>
                            </div>
                        </div>
                    )}
                </div>
            </div>
        </header>
    );
}
