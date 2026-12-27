import { useEffect, useMemo, useRef, useState } from "react";
import {
    BookOpen,
    CheckCircle2,
    FileArchive,
    FileText,
    Film,
    Loader2,
    MessageSquare,
    Paperclip,
    Search,
    Send,
    Sparkles,
    Trash2,
    UploadCloud,
    X,
} from "lucide-react";
import { formatBytes, studioFetch } from "../../lib/studio-api";
import type { AssistantQuestion, AssistantQuestionOption, ChatMessage, ConfirmationAction, PromptLibraryItem } from "./types";

interface StudioChatPanelProps {
    messages: ChatMessage[];
    sending: boolean;
    confirmingMessageId: string | null;
    aspectRatio: "9:16" | "16:9" | "1:1";
    onChangeAspectRatio: (ar: "9:16" | "16:9" | "1:1") => void;
    onSendIntake: (payload: { text: string; files: File[] }) => Promise<void>;
    onAnswerOption: (messageId: string, question: AssistantQuestion, option: AssistantQuestionOption) => Promise<void>;
    chatMode: "intake" | "chat";
    onChangeChatMode: (mode: "intake" | "chat") => void;
    onSendChat: (text: string) => Promise<void>;
    onConfirmCard: (messageId: string, action: ConfirmationAction, meta: { pipelineId?: string; projectId?: string }) => Promise<void>;
    onClearChat: () => void;
    selectedShotId: string | null;
    onApplyPromptToShot?: (promptText: string) => Promise<void>;
}

const ACCEPTED_FILES =
    ".txt,.md,.json,.csv,.png,.jpg,.jpeg,.webp,.mp4,.mov,.webm,.mp3,.wav,.m4a,.zip";

const QUICK_STARTERS = [
    {
        label: "边问边做",
        text: "帮我做一部短剧",
    },
    {
        label: "粘贴现成剧本",
        text: "# 午夜信号\n角色：苏念、顾沉\n\n第一场：雨夜天台\n苏念握着加密终端望向城市霓虹。\n苏念：「距离发射只剩十二分钟。」\n\n第二场：电梯井追踪\n顾沉破门而入截住去路。\n顾沉：「把芯片交给我，今晚就能结束。」",
    },
    {
        label: "导入分镜表",
        text: "镜1：【雨夜开场】景别：低机位缓推 | 画面：暴雨霓虹旧街积水倒影，@Image1 林晚撑伞步入镜头 | 台词：林晚：「他们说那晚没人活着走出去。」 | 5秒\n镜2：【线索特写】景别：微距特写 | 画面：黄铜怀表亮起冷蓝全息刻度 | 台词：林晚：「怎么会是明天的日期？」 | 4秒\n镜3：【双人对峙】景别：过肩正反打 | 画面：天台玻璃温室雨幕前，@Image1 林晚与@Image2 陈默对望 | 台词：陈默：「交出怀表，你还能全身而退。」 | 5秒",
    },
];

export function StudioChatPanel({
    messages,
    sending,
    confirmingMessageId,
    aspectRatio,
    onChangeAspectRatio,
    onSendIntake,
    onAnswerOption,
    chatMode,
    onChangeChatMode,
    onSendChat,
    onConfirmCard,
    onClearChat,
    selectedShotId,
    onApplyPromptToShot,
}: StudioChatPanelProps) {
    const [text, setText] = useState("");
    const [stagedFiles, setStagedFiles] = useState<File[]>([]);
    const [dragOver, setDragOver] = useState(false);

    // 161 条提示词案例库内联弹窗
    const [promptOpen, setPromptOpen] = useState(false);
    const [promptLoading, setPromptLoading] = useState(false);
    const [promptItems, setPromptItems] = useState<PromptLibraryItem[]>([]);
    const [promptCategories, setPromptCategories] = useState<string[]>([]);
    const [promptSearch, setPromptSearch] = useState("");
    const [promptCategory, setPromptCategory] = useState("全部");

    const fileInputRef = useRef<HTMLInputElement | null>(null);
    const bottomRef = useRef<HTMLDivElement | null>(null);
    const dragCounter = useRef(0);

    useEffect(() => {
        bottomRef.current?.scrollIntoView({ behavior: "smooth" });
    }, [messages.length, sending]);

    // 首次加载提示词总数，打开弹窗时可立即可搜
    useEffect(() => {
        let active = true;
        const loadPrompts = async () => {
            setPromptLoading(true);
            const res = await studioFetch<{ items: PromptLibraryItem[]; categories: string[]; total: number }>(
                "/api/studio/prompts?hasPrompt=yes",
            );
            if (active && res.ok && res.data) {
                setPromptItems(res.data.items || []);
                setPromptCategories(["全部", ...(res.data.categories || [])]);
            }
            if (active) setPromptLoading(false);
        };
        void loadPrompts();
        return () => {
            active = false;
        };
    }, []);

    const filteredPrompts = useMemo(() => {
        const q = promptSearch.trim().toLowerCase();
        return promptItems.filter((item) => {
            if (promptCategory !== "全部" && item.category !== promptCategory) return false;
            if (!q) return true;
            return (
                item.title.toLowerCase().includes(q) ||
                item.promptText.toLowerCase().includes(q) ||
                item.category.toLowerCase().includes(q) ||
                item.tags.some((t) => t.toLowerCase().includes(q))
            );
        });
    }, [promptItems, promptSearch, promptCategory]);

    const addFiles = (incoming: File[]) => {
        if (incoming.length === 0) return;
        setStagedFiles((prev) => {
            const existingKeys = new Set(prev.map((f) => `${f.name}:${f.size}`));
            const merged = [...prev];
            for (const f of incoming) {
                const k = `${f.name}:${f.size}`;
                if (!existingKeys.has(k)) {
                    existingKeys.add(k);
                    merged.push(f);
                }
            }
            return merged;
        });
    };

    const handleSubmit = async () => {
        if (sending) return;
        const trimmed = text.trim();
        if (!trimmed && stagedFiles.length === 0) return;
        if (chatMode === "chat" && trimmed && stagedFiles.length === 0) {
            setText("");
            await onSendChat(trimmed);
            return;
        }
        const filesToSend = [...stagedFiles];
        setText("");
        setStagedFiles([]);
        await onSendIntake({ text: trimmed, files: filesToSend });
    };

    return (
        <section
            className="w-[350px] xl:w-[372px] shrink-0 bg-white border-r border-slate-200/90 flex flex-col h-full relative overflow-hidden"
            onDragEnter={(e) => {
                e.preventDefault();
                dragCounter.current += 1;
                setDragOver(true);
            }}
            onDragOver={(e) => {
                e.preventDefault();
            }}
            onDragLeave={(e) => {
                e.preventDefault();
                dragCounter.current = Math.max(0, dragCounter.current - 1);
                if (dragCounter.current === 0) setDragOver(false);
            }}
            onDrop={(e) => {
                e.preventDefault();
                dragCounter.current = 0;
                setDragOver(false);
                const dropped = Array.from(e.dataTransfer.files ?? []);
                if (dropped.length > 0) addFiles(dropped);
            }}
        >
            {/* 全栏拖拽浮层 */}
            {dragOver && (
                <div className="absolute inset-2 z-40 rounded-2xl border-2 border-dashed border-indigo-500 bg-indigo-50/95 backdrop-blur-xs flex flex-col items-center justify-center p-6 text-center pointer-events-none">
                    <UploadCloud className="h-10 w-10 text-indigo-600 mb-2" />
                    <div className="text-sm font-semibold text-indigo-900">松开即可智能识别并接管流程</div>
                    <div className="text-xs text-indigo-600/90 mt-1.5 leading-relaxed">
                        支持剧本 (.txt/.md)、分镜表 (.json/.csv)、角色/分镜图、视频、音频，或半成品项目 .zip
                    </div>
                </div>
            )}

            {/* 左栏头部 */}
            <div className="px-4 py-3 border-b border-slate-200/80 flex items-center justify-between gap-2 shrink-0">
                <div className="flex items-center gap-2 min-w-0">
                    <div className="h-7 w-7 rounded-lg bg-indigo-50 text-indigo-600 flex items-center justify-center shrink-0">
                        <Sparkles className="h-3.5 w-3.5" />
                    </div>
                    <div className="min-w-0">
                        <div className="text-[13px] font-semibold text-slate-900 flex items-center gap-1.5">
                            <span>创作助手</span>
                            <span className="text-[10px] font-medium px-1.5 py-0.5 rounded-full bg-indigo-50 text-indigo-700 border border-indigo-100">
                                边问边做 · 5阶段接力
                            </span>
                        </div>
                        <div className="text-[11px] text-slate-400 truncate">
                            先问关键问题，再出草案；生成需你确认
                        </div>
                    </div>
                </div>
                {messages.length > 1 && (
                    <button
                        type="button"
                        onClick={onClearChat}
                        title="重置对话记录"
                        className="h-7 w-7 rounded-md text-slate-400 hover:text-slate-700 hover:bg-slate-100 inline-flex items-center justify-center transition"
                    >
                        <Trash2 className="h-3.5 w-3.5" />
                    </button>
                )}
            </div>

            {/* 对话消息流 */}
            <div className="flex-1 overflow-y-auto px-3.5 py-3.5 space-y-3.5 bg-slate-50/40">
                {messages.map((msg) => (
                    <div
                        key={msg.id}
                        className={`flex flex-col ${msg.role === "user" ? "items-end" : "items-start"}`}
                    >
                        {msg.role === "user" ? (
                            <div className="max-w-[88%] rounded-2xl rounded-tr-sm bg-slate-900 text-white px-3.5 py-2.5 text-xs leading-relaxed shadow-xs">
                                {msg.text && <div className="whitespace-pre-wrap break-words">{msg.text}</div>}
                                {msg.files && msg.files.length > 0 && (
                                    <div className="flex flex-wrap gap-1.5 mt-2">
                                        {msg.files.map((f, idx) => (
                                            <span
                                                key={`${f.name}-${idx}`}
                                                className="inline-flex items-center gap-1 px-2 py-0.5 rounded-md bg-white/15 text-[11px]"
                                            >
                                                <FileText className="h-3 w-3 shrink-0" />
                                                <span className="max-w-[160px] truncate">{f.name}</span>
                                            </span>
                                        ))}
                                    </div>
                                )}
                            </div>
                        ) : (
                            <div className="w-full space-y-2">
                                <div className="rounded-2xl rounded-tl-sm bg-white border border-slate-200/90 px-3.5 py-3 text-xs text-slate-700 leading-relaxed shadow-2xs">
                                    {(msg.modeLabel || msg.resumedStageLabel) && (
                                        <div className="flex flex-wrap items-center gap-1.5 mb-2">
                                            {msg.modeLabel && (
                                                <span className="text-[10px] font-medium px-2 py-0.5 rounded-full bg-indigo-50 text-indigo-700 border border-indigo-100">
                                                    识别：{msg.modeLabel}
                                                </span>
                                            )}
                                            {msg.resumedStageLabel && (
                                                <span className="text-[10px] font-medium px-2 py-0.5 rounded-full bg-emerald-50 text-emerald-700 border border-emerald-200">
                                                    已定位：{msg.resumedStageLabel}
                                                </span>
                                            )}
                                        </div>
                                    )}
                                    <div className="whitespace-pre-wrap break-words">{msg.text}</div>

                                    {/* 边问边做：关键问题可点选项（回答后原消息自动收起） */}
                                    {msg.questions && msg.questions.length > 0 && !msg.answeredLabel && (
                                        <div className="mt-3 space-y-2">
                                            {msg.questions.map((q) => (
                                                <div
                                                    key={q.id}
                                                    className="rounded-xl border border-indigo-200/80 bg-indigo-50/50 p-2.5 space-y-2"
                                                >
                                                    <div className="text-[11px] font-medium text-slate-700 leading-relaxed">
                                                        {q.prompt}
                                                    </div>
                                                    <div className="flex flex-wrap gap-1.5">
                                                        {q.options.map((opt) => (
                                                            <button
                                                                key={opt.id}
                                                                type="button"
                                                                disabled={sending}
                                                                title={opt.hint || opt.label}
                                                                onClick={() => void onAnswerOption(msg.id, q, opt)}
                                                                className="px-2.5 py-1.5 rounded-lg border border-indigo-200 bg-white hover:border-indigo-400 hover:bg-indigo-50 disabled:opacity-50 disabled:cursor-not-allowed text-[11px] text-indigo-800 text-left leading-snug transition shadow-2xs"
                                                            >
                                                                {opt.label}
                                                            </button>
                                                        ))}
                                                    </div>
                                                    {q.allowFreeText && (
                                                        <div className="text-[10px] text-slate-400">
                                                            也可以直接在下方输入框用自己的话回答
                                                        </div>
                                                    )}
                                                </div>
                                            ))}
                                        </div>
                                    )}

                                    {/* 交互式内联确认卡片 */}
                                    {msg.confirmationCard && (
                                        <div className="mt-3 rounded-xl border border-indigo-200/80 bg-gradient-to-b from-indigo-50/60 to-white p-3 space-y-2.5">
                                            <div className="flex items-start justify-between gap-2">
                                                <div>
                                                    <div className="text-xs font-semibold text-slate-900">
                                                        {msg.confirmationCard.title}
                                                    </div>
                                                    <div className="text-[11px] text-slate-600 mt-0.5 leading-relaxed">
                                                        {msg.confirmationCard.description}
                                                    </div>
                                                </div>
                                                {msg.confirmationCard.confirmed && (
                                                    <span className="shrink-0 inline-flex items-center gap-1 text-[10px] font-medium px-2 py-0.5 rounded-full bg-emerald-100 text-emerald-700">
                                                        <CheckCircle2 className="h-3 w-3" />
                                                        已确认
                                                    </span>
                                                )}
                                            </div>

                                            {msg.confirmationCard.highlights.length > 0 && (
                                                <ul className="space-y-1 text-[11px] text-slate-600">
                                                    {msg.confirmationCard.highlights.map((h, idx) => (
                                                        <li key={idx} className="flex items-start gap-1.5">
                                                            <span className="mt-1.5 h-1.5 w-1.5 rounded-full bg-indigo-500 shrink-0" />
                                                            <span>{h}</span>
                                                        </li>
                                                    ))}
                                                </ul>
                                            )}

                                            {msg.confirmationCard.thumbnails.length > 0 && (
                                                <div className="grid grid-cols-3 gap-1.5 pt-0.5">
                                                    {msg.confirmationCard.thumbnails.map((tb) => {
                                                        const isVideo =
                                                            tb.mimeType?.startsWith("video/") ||
                                                            tb.category === "video" ||
                                                            tb.category === "final_video";
                                                        const isAudio =
                                                            tb.mimeType?.startsWith("audio/") ||
                                                            tb.category === "bgm" ||
                                                            tb.category === "voice" ||
                                                            tb.category === "sfx" ||
                                                            tb.category === "ambience";
                                                        return (
                                                            <div
                                                                key={tb.assetId}
                                                                className="rounded-lg overflow-hidden border border-slate-200 bg-slate-100 aspect-[4/3] relative flex items-center justify-center"
                                                            >
                                                                {isVideo ? (
                                                                    <>
                                                                        <video
                                                                            src={tb.url}
                                                                            muted
                                                                            preload="metadata"
                                                                            playsInline
                                                                            className="w-full h-full object-cover bg-slate-900"
                                                                        />
                                                                        <span className="absolute top-1 right-1 inline-flex items-center gap-0.5 rounded bg-slate-900/75 text-white text-[8px] font-medium px-1 py-0.5">
                                                                            <Film className="h-2.5 w-2.5" />
                                                                            视频
                                                                        </span>
                                                                    </>
                                                                ) : isAudio ? (
                                                                    <div className="w-full h-full bg-indigo-50 flex flex-col items-center justify-center text-indigo-600 px-1 pb-3">
                                                                        <FileText className="h-4 w-4" />
                                                                        <span className="text-[9px] font-medium mt-0.5">音轨</span>
                                                                    </div>
                                                                ) : (
                                                                    <img
                                                                        src={tb.url}
                                                                        alt={tb.name}
                                                                        className="w-full h-full object-cover"
                                                                    />
                                                                )}
                                                                <span className="absolute inset-x-0 bottom-0 bg-slate-900/65 text-white text-[9px] px-1 py-0.5 truncate">
                                                                    {tb.name}
                                                                </span>
                                                            </div>
                                                        );
                                                    })}
                                                </div>
                                            )}

                                            {msg.confirmationCard.confirmed ? (
                                                <div className="text-[11px] text-emerald-700 bg-emerald-50 border border-emerald-200/80 rounded-lg px-2.5 py-1.5">
                                                    {msg.confirmationCard.confirmedNote || "已通过人工确认并推进至下一步。"}
                                                </div>
                                            ) : (
                                                <div className="flex flex-col gap-1.5 pt-1">
                                                    <button
                                                        type="button"
                                                        disabled={confirmingMessageId === msg.id}
                                                        onClick={() =>
                                                            void onConfirmCard(msg.id, msg.confirmationCard!.action, {
                                                                pipelineId: msg.confirmationCard!.pipelineId,
                                                                projectId: msg.confirmationCard!.projectId,
                                                            })
                                                        }
                                                        className="w-full h-8 rounded-lg bg-indigo-600 hover:bg-indigo-700 disabled:opacity-60 text-white text-xs font-medium inline-flex items-center justify-center gap-1.5 shadow-xs transition"
                                                    >
                                                        {confirmingMessageId === msg.id ? (
                                                            <>
                                                                <Loader2 className="h-3.5 w-3.5 animate-spin" />
                                                                <span>执行中...</span>
                                                            </>
                                                        ) : (
                                                            <>
                                                                <CheckCircle2 className="h-3.5 w-3.5" />
                                                                <span>确认并继续：{msg.confirmationCard.action.label}</span>
                                                            </>
                                                        )}
                                                    </button>
                                                    {msg.confirmationCard.action.secondaryLabel &&
                                                        msg.confirmationCard.action.secondaryType && (
                                                            <button
                                                                type="button"
                                                                disabled={confirmingMessageId === msg.id}
                                                                onClick={() =>
                                                                    void onConfirmCard(
                                                                        msg.id,
                                                                        {
                                                                            type: msg.confirmationCard!.action.secondaryType!,
                                                                            gate: msg.confirmationCard!.action.secondaryGate,
                                                                            label: msg.confirmationCard!.action.secondaryLabel!,
                                                                        },
                                                                        {
                                                                            pipelineId: msg.confirmationCard!.pipelineId,
                                                                            projectId: msg.confirmationCard!.projectId,
                                                                        },
                                                                    )
                                                                }
                                                                className="w-full h-7 rounded-lg border border-slate-200 bg-white hover:bg-slate-50 text-slate-600 text-[11px] font-medium transition"
                                                            >
                                                                {msg.confirmationCard.action.secondaryLabel}
                                                            </button>
                                                        )}
                                                </div>
                                            )}
                                        </div>
                                    )}
                                </div>
                            </div>
                        )}
                    </div>
                ))}

                {/* 快捷示例按钮（始终在对话初期或空闲时轻松点击） */}
                {messages.length <= 2 && (
                    <div className="space-y-2 pt-1">
                        <div className="text-[11px] font-medium text-slate-400 px-0.5">一键体验不同起点：</div>
                        <div className="flex flex-wrap gap-1.5">
                            {QUICK_STARTERS.map((st) => (
                                <button
                                    key={st.label}
                                    type="button"
                                    onClick={() => setText(st.text)}
                                    className="px-2.5 py-1.5 rounded-lg border border-slate-200 bg-white hover:border-indigo-300 hover:text-indigo-700 text-[11px] text-slate-600 transition shadow-2xs"
                                >
                                    {st.label}
                                </button>
                            ))}
                            <button
                                type="button"
                                onClick={() => fileInputRef.current?.click()}
                                className="px-2.5 py-1.5 rounded-lg border border-dashed border-indigo-300 bg-indigo-50/50 hover:bg-indigo-50 text-[11px] text-indigo-700 inline-flex items-center gap-1 transition"
                            >
                                <FileArchive className="h-3 w-3" />
                                <span>上传素材 / .zip 续接</span>
                            </button>
                        </div>
                    </div>
                )}

                {sending && (
                    <div className="flex items-center gap-2 text-xs text-indigo-600 bg-white border border-indigo-100 rounded-xl px-3 py-2.5 shadow-2xs">
                        <Loader2 className="h-3.5 w-3.5 animate-spin shrink-0" />
                        <span>正在理解你的想法并推进当前流水线阶段...</span>
                    </div>
                )}

                <div ref={bottomRef} />
            </div>

            {/* 内联可搜索 161 条提示词案例库弹窗 */}
            {promptOpen && (
                <div className="absolute left-3 right-3 bottom-[152px] z-30 rounded-2xl border border-slate-200 bg-white shadow-2xl flex flex-col max-h-[380px] overflow-hidden">
                    <div className="px-3 py-2.5 border-b border-slate-100 flex items-center justify-between gap-2 bg-slate-50/70">
                        <div className="flex items-center gap-1.5 text-xs font-semibold text-slate-900">
                            <BookOpen className="h-3.5 w-3.5 text-indigo-600" />
                            <span>提示词案例库</span>
                            <span className="text-[10px] font-medium px-1.5 py-0.5 rounded-full bg-indigo-100 text-indigo-700">
                                {promptItems.length} 条
                            </span>
                        </div>
                        <button
                            type="button"
                            onClick={() => setPromptOpen(false)}
                            className="h-6 w-6 rounded-md text-slate-400 hover:text-slate-700 hover:bg-slate-200/60 inline-flex items-center justify-center"
                        >
                            <X className="h-3.5 w-3.5" />
                        </button>
                    </div>
                    <div className="p-2.5 border-b border-slate-100 space-y-2">
                        <div className="relative">
                            <Search className="h-3.5 w-3.5 text-slate-400 absolute left-2.5 top-1/2 -translate-y-1/2" />
                            <input
                                type="text"
                                value={promptSearch}
                                onChange={(e) => setPromptSearch(e.target.value)}
                                placeholder="搜索运镜、剧情、氛围、标签（如：霓虹、一镜到底、悬疑）..."
                                className="w-full h-8 pl-8 pr-3 rounded-lg border border-slate-200 text-xs focus:outline-none focus:border-indigo-400"
                            />
                        </div>
                        <div className="flex gap-1 overflow-x-auto pb-0.5">
                            {promptCategories.slice(0, 12).map((cat) => (
                                <button
                                    key={cat}
                                    type="button"
                                    onClick={() => setPromptCategory(cat)}
                                    className={`shrink-0 px-2 py-0.5 rounded-full text-[10px] font-medium transition ${
                                        promptCategory === cat
                                            ? "bg-indigo-600 text-white"
                                            : "bg-slate-100 text-slate-600 hover:bg-slate-200"
                                    }`}
                                >
                                    {cat}
                                </button>
                            ))}
                        </div>
                    </div>
                    <div className="flex-1 overflow-y-auto p-2 space-y-1.5">
                        {promptLoading ? (
                            <div className="py-8 text-center text-xs text-slate-400">加载案例库中...</div>
                        ) : filteredPrompts.length === 0 ? (
                            <div className="py-8 text-center text-xs text-slate-400">没有匹配的提示词案例</div>
                        ) : (
                            filteredPrompts.slice(0, 40).map((item) => (
                                <div
                                    key={item.id}
                                    className="rounded-xl border border-slate-200/80 hover:border-indigo-300 bg-white p-2.5 transition"
                                >
                                    <div className="flex items-center justify-between gap-2">
                                        <div className="text-xs font-medium text-slate-800 truncate">{item.title}</div>
                                        <div className="flex items-center gap-1 shrink-0">
                                            <span className="text-[10px] px-1.5 py-0.5 rounded bg-slate-100 text-slate-600">
                                                {item.category}
                                            </span>
                                            <span className="text-[10px] px-1.5 py-0.5 rounded bg-amber-50 text-amber-700">
                                                {item.requiresReference ? "需参考图" : "纯提示词"}
                                            </span>
                                        </div>
                                    </div>
                                    <p className="text-[11px] text-slate-500 line-clamp-2 mt-1 leading-relaxed">
                                        {item.promptText}
                                    </p>
                                    <div className="flex items-center gap-1.5 mt-2">
                                        <button
                                            type="button"
                                            onClick={() => {
                                                setText((prev) => (prev ? `${prev}\n${item.promptText}` : item.promptText));
                                                setPromptOpen(false);
                                            }}
                                            className="h-6 px-2 rounded-md bg-indigo-50 hover:bg-indigo-100 text-indigo-700 text-[10px] font-medium transition"
                                        >
                                            填入输入框
                                        </button>
                                        {selectedShotId && onApplyPromptToShot && (
                                            <button
                                                type="button"
                                                onClick={() => {
                                                    void onApplyPromptToShot(item.promptText);
                                                    setPromptOpen(false);
                                                }}
                                                className="h-6 px-2 rounded-md border border-slate-200 hover:bg-slate-50 text-slate-700 text-[10px] font-medium transition"
                                            >
                                                直接应用到当前选中分镜
                                            </button>
                                        )}
                                    </div>
                                </div>
                            ))
                        )}
                    </div>
                </div>
            )}

            {/* 底部输入区 */}
            <div className="border-t border-slate-200/90 bg-white p-3 shrink-0 space-y-2">
                {/* 已暂存文件条 */}
                {stagedFiles.length > 0 && (
                    <div className="flex flex-wrap gap-1.5 max-h-20 overflow-y-auto">
                        {stagedFiles.map((file, idx) => (
                            <span
                                key={`${file.name}-${idx}`}
                                className="inline-flex items-center gap-1.5 pl-2 pr-1 py-1 rounded-lg bg-indigo-50 border border-indigo-200 text-[11px] text-indigo-800"
                            >
                                <Film className="h-3 w-3 shrink-0 text-indigo-500" />
                                <span className="max-w-[140px] truncate">{file.name}</span>
                                <span className="text-[10px] text-indigo-500">{formatBytes(file.size)}</span>
                                <button
                                    type="button"
                                    onClick={() => setStagedFiles((prev) => prev.filter((_, i) => i !== idx))}
                                    className="h-4 w-4 rounded hover:bg-indigo-200/70 inline-flex items-center justify-center"
                                >
                                    <X className="h-2.5 w-2.5" />
                                </button>
                            </span>
                        ))}
                    </div>
                )}

                <textarea
                    rows={3}
                    value={text}
                    onChange={(e) => setText(e.target.value)}
                    onKeyDown={(e) => {
                        if (e.key === "Enter" && !e.shiftKey) {
                            e.preventDefault();
                            void handleSubmit();
                        }
                    }}
                    placeholder={chatMode === "chat" ? "直接问模型，例如：帮我写一段雨夜霓虹的开场旁白…" : "说说你的故事想法、回答上方问题，或粘贴剧本/分镜表、拖入素材与 .zip..."}
                    className="w-full resize-none rounded-xl border border-slate-200 bg-slate-50/70 focus:bg-white focus:border-indigo-400 focus:outline-none px-3 py-2 text-xs text-slate-800 placeholder:text-slate-400 leading-relaxed transition"
                />

                <div className="flex items-center justify-between gap-2">
                    <div className="flex items-center gap-1.5">
                        <button
                            type="button"
                            onClick={() => fileInputRef.current?.click()}
                            className="h-8 px-2.5 rounded-lg border border-slate-200 bg-white hover:bg-slate-50 text-slate-600 text-[11px] font-medium inline-flex items-center gap-1 transition"
                            title="上传文本、分镜表、图片、视频、音频或项目 .zip"
                        >
                            <Paperclip className="h-3.5 w-3.5" />
                            <span>文件/ZIP</span>
                        </button>
                        <input
                            ref={fileInputRef}
                            type="file"
                            multiple
                            accept={ACCEPTED_FILES}
                            className="hidden"
                            onChange={(e) => {
                                const picked = Array.from(e.target.files ?? []);
                                e.target.value = "";
                                addFiles(picked);
                            }}
                        />

                        <button
                            type="button"
                            onClick={() => setPromptOpen((v) => !v)}
                            className={`h-8 px-2.5 rounded-lg border text-[11px] font-medium inline-flex items-center gap-1 transition ${
                                promptOpen
                                    ? "border-indigo-300 bg-indigo-50 text-indigo-700"
                                    : "border-slate-200 bg-white hover:bg-slate-50 text-slate-600"
                            }`}
                        >
                            <BookOpen className="h-3.5 w-3.5" />
                            <span>案例库</span>
                            <span className="text-[10px] px-1 rounded bg-indigo-100 text-indigo-700">
                                {promptItems.length || 161}
                            </span>
                        </button>

                        <button
                            type="button"
                            onClick={() => onChangeChatMode(chatMode === "chat" ? "intake" : "chat")}
                            className={`h-8 px-2.5 rounded-lg border text-[11px] font-medium inline-flex items-center gap-1 transition ${
                                chatMode === "chat"
                                    ? "border-indigo-300 bg-indigo-50 text-indigo-700"
                                    : "border-slate-200 bg-white hover:bg-slate-50 text-slate-600"
                            }`}
                            title="切换：AI 对话直接调用 Muse2API 网关模型回复；创意导入走五阶段编排"
                        >
                            <MessageSquare className="h-3.5 w-3.5" />
                            <span>{chatMode === "chat" ? "AI 对话" : "创意导入"}</span>
                        </button>

                        <select
                            value={aspectRatio}
                            onChange={(e) => onChangeAspectRatio(e.target.value as "9:16" | "16:9" | "1:1")}
                            className="h-8 px-1.5 rounded-lg border border-slate-200 bg-white text-[11px] text-slate-600 focus:outline-none"
                            title="画幅比例"
                        >
                            <option value="9:16">9:16</option>
                            <option value="16:9">16:9</option>
                            <option value="1:1">1:1</option>
                        </select>
                    </div>

                    <button
                        type="button"
                        disabled={sending || (!text.trim() && stagedFiles.length === 0)}
                        onClick={() => void handleSubmit()}
                        className="h-8 px-3.5 rounded-lg bg-indigo-600 hover:bg-indigo-700 disabled:opacity-45 text-white text-xs font-medium inline-flex items-center gap-1.5 shadow-xs transition shrink-0"
                    >
                        {sending ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Send className="h-3.5 w-3.5" />}
                        <span>{chatMode === "chat" ? "问模型" : "发送"}</span>
                    </button>
                </div>
            </div>
        </section>
    );
}
