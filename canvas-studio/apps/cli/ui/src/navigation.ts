import {
    ArrowRightLeft,
    BookOpen,
    Clapperboard,
    Cpu,
    Film,
    Images,
    Maximize2,
    Music,
    Plug,
    Sparkles,
    Wrench,
} from "lucide-react";

export const navigationTools = [
    {
        slug: "storyboard",
        label: "分镜道",
        icon: Clapperboard,
    },
    {
        slug: "canvas",
        label: "无限画布",
        icon: Maximize2,
    },
    {
        slug: "studio-create",
        label: "创作编排",
        icon: Sparkles,
    },
    {
        slug: "studio-assets",
        label: "资产库",
        icon: Images,
    },
    {
        slug: "prompt-library",
        label: "提示词库",
        icon: BookOpen,
    },
    {
        slug: "video-studio",
        label: "合片台",
        icon: Film,
    },
    {
        slug: "audio-studio",
        label: "音源频道",
        icon: Music,
    },
    {
        slug: "providers",
        label: "模型适配",
        icon: Cpu,
    },
    {
        slug: "channels",
        label: "渠道调度",
        icon: ArrowRightLeft,
    },
    {
        slug: "toolbox",
        label: "短剧工具箱",
        icon: Wrench,
    },
    {
        slug: "mcp-tools",
        label: "MCP 连接器",
        icon: Plug,
    },
] as const;
