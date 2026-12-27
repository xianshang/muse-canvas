export type IntakeMode = "idea" | "script" | "storyboard" | "assets" | "project_zip";
export type CenterViewMode = "pipeline" | "canvas";
export type StageIndex = 1 | 2 | 3 | 4 | 5;
export type StageStatus = "completed" | "active" | "waiting_confirm" | "not_started";
export type AssetDrawerTab = "casting" | "images" | "media" | "finals";

export type CharacterProfileFieldKey = "age" | "face" | "hair" | "costume" | "accessories" | "build" | "temperament" | "signature";
export type CharacterProfileFields = Record<CharacterProfileFieldKey, string>;

export interface CharacterViewRef {
    angle: string;
    assetId: string;
    versionId?: string;
    label?: string;
}

export interface CharacterMemoryEntry {
    name: string;
    description: string;
    role?: string;
    assetId?: string;
    mainAssetId?: string;
    locked?: boolean;
    voice?: string;
    profile?: CharacterProfileFields;
    profileConfirmed?: boolean;
    profileConfirmedAt?: string;
    profileLocked?: boolean;
    profileLockedAt?: string;
    profileDraft?: boolean;
    mainVersionId?: string;
    views?: CharacterViewRef[];
}

export type CharacterVersionStatus = "candidate" | "locked" | "eliminated";

export interface CharacterVersionRecord {
    id: string;
    projectId: string;
    characterName: string;
    versionNo: number;
    assetId: string;
    assetUrl: string;
    viewAngle: string;
    viewAngleLabel: string;
    profileSnapshot: CharacterProfileFields;
    promptUsed: string;
    status: CharacterVersionStatus;
    isMain: boolean;
    sourceTaskId: string | null;
    createdAt: string;
}

export interface ShotCharacterVersionRef {
    name: string;
    versionId: string;
    versionNo: number;
    status: CharacterVersionStatus;
    statusLabel: string;
    assetId: string;
    viewAngle: string;
    viewAngleLabel: string;
    label: string;
}

export interface StudioProject {
    id: string;
    title: string;
    canvasProjectId: string;
    logline: string;
    aspectRatio: "9:16" | "16:9" | "1:1" | string;
    status: string;
    shotCount?: number;
    memory: {
        characters: CharacterMemoryEntry[];
        scenes: Array<{ name: string; description: string; assetId?: string }>;
        lastEpisodeNumber: number;
        lastEpisodeEndFrameAssetId?: string;
        lastEpisodeSummary?: string;
        continuousEpisodes?: number[];
        continuousEpisodeMode?: "extend" | "last_frame" | string;
        qcMaxRetries?: number;
        ttsVoice?: string;
    };
    createdAt: string;
    updatedAt: string;
}

export interface PipelineGates {
    scriptApproved: boolean;
    scriptApprovedAt?: string;
    castingLocked: boolean;
    castingLockedAt?: string;
    storyboardApproved: boolean;
    storyboardApprovedAt?: string;
    renderApproved: boolean;
    renderApprovedAt?: string;
}

export interface PipelineScript {
    title: string;
    logline: string;
    episodeNumber: number;
    synopsis: string;
    beats: Array<{ scene: number; heading: string; action: string; dialogue: string }>;
}

export interface PipelineAssetPlan {
    characters: Array<{
        name: string;
        role: string;
        visualPrompt: string;
        assetId?: string;
        locked?: boolean;
        mainAssetId?: string;
        mainVersionId?: string;
        profile?: CharacterProfileFields;
        profileConfirmed?: boolean;
        profileLocked?: boolean;
        profileDraft?: boolean;
        views?: CharacterViewRef[];
    }>;
    scenes: Array<{ name: string; lighting: string; visualPrompt: string; assetId?: string }>;
    props: Array<{ name: string; visualPrompt: string; assetId?: string }>;
}

export interface AgentPipeline {
    id: string;
    projectId: string;
    canvasProjectId: string;
    episodeNumber: number;
    parentPipelineId: string | null;
    idea: string;
    stage: "script_draft" | "casting_ready" | "storyboard_ready" | "images_generated" | "videos_generated";
    gates: PipelineGates;
    script: PipelineScript | null;
    assetPlan: PipelineAssetPlan | null;
    storyboardShotIds: string[];
    taskIds: string[];
    createdAt: string;
    updatedAt: string;
}

export interface StoryboardShot {
    id: string;
    projectId: string;
    canvasProjectId: string;
    canvasNodeId: string;
    episode: number;
    scene: number;
    shot: number;
    title: string;
    prompt: string;
    dialogue: string;
    camera: string;
    durationSec: number;
    aspectRatio: string;
    characterAssetIds: string[];
    sceneAssetId: string | null;
    referenceTags: string[];
    imageAssetId: string | null;
    firstFrameAssetId?: string | null;
    lastFrameAssetId?: string | null;
    videoMode?: "standard" | "extend" | "edit" | string;
    continueFromShotId?: string | null;
    continuationMode?: "none" | "extend" | "last_frame" | string;
    videoAssetId: string | null;
    audioAssetId: string | null;
    status: "pending" | "image_ready" | "video_ready" | "failed";
    sortOrder: number;
    createdAt: string;
    updatedAt: string;
}

export interface StudioAsset {
    id: string;
    category: string;
    name: string;
    sha256: string;
    mimeType: string;
    sizeBytes: number;
    tags: string[];
    version: number;
    lineageId: string;
    parentAssetId: string | null;
    locked: boolean;
    lockedAt: string | null;
    prompt: string;
    licenseStatus: string;
    sourceNote: string;
    metadata?: Record<string, unknown>;
    url: string;
    createdAt: string;
    updatedAt: string;
}

export interface AudioTrackItem {
    id: string;
    projectId?: string | null;
    title: string;
    assetId: string;
    kind: string;
    mood: string;
    sceneTag: string;
    durationSec: number;
}

export interface ExportJobItem {
    id: string;
    projectId: string | null;
    title: string;
    status: string;
    progress: number;
    stage: string;
    format: string;
    durationSec: number | null;
    outputSizeBytes: number | null;
    outputUrl: string | null;
    downloadUrl: string | null;
    createdAt: string;
}

export interface WorkspaceSnapshot {
    project: StudioProject;
    pipeline: AgentPipeline | null;
    shots: StoryboardShot[];
    tasks: Array<{
        id: string;
        kind: string;
        status: string;
        shotId?: string | null;
        errorMessage?: string | null;
    }>;
    projectAssetIds: string[];
    assets: StudioAsset[];
    audioTracks: AudioTrackItem[];
    exports: ExportJobItem[];
    qcRecords?: ShotQcRecord[];
    videoChain?: VideoChainStep[];
    characterVersions?: CharacterVersionRecord[];
    shotCharacterVersions?: Record<string, ShotCharacterVersionRef[]>;
}

export interface ShotQcIssue {
    code: string;
    label: string;
    detail?: string;
    severity?: string;
    [key: string]: unknown;
}

export interface ShotQcRecord {
    id: string;
    projectId: string;
    shotId: string;
    attemptNo: number;
    generationKind: "generate" | "regenerate" | "feedback_reroll" | "manual_qc" | "chain" | string;
    videoAssetId: string | null;
    taskId: string | null;
    promptUsed: string;
    feedback: string;
    metrics: Record<string, unknown>;
    issues: ShotQcIssue[];
    passed: boolean;
    durationSec: number;
    createdAt: string;
}

export interface VideoChainStep {
    shotId: string;
    episode: number;
    scene: number;
    shot: number;
    title: string;
    orderLabel: string;
    continuation: {
        mode: "extend" | "last_frame";
        fromShotId: string;
        fromTitle: string;
        source: "explicit" | "episode";
    } | null;
    state: "ready" | "pending" | "blocked" | "failed";
    reason?: string;
    videoAssetId: string | null;
    episodeContinuous: boolean;
}

export interface OverviewSnapshot {
    stats: {
        projects: number;
        shots: number;
        assets: number;
        prompts: number;
        pipelines: number;
        videoExports: number;
    };
    provider: {
        activeProviderId: string;
        name: string;
        baseUrl: string;
        hasApiKey: boolean;
    };
    capabilities: {
        healthy: boolean;
        mode: string;
        models: string[];
    };
    ffmpeg: {
        available: boolean;
        ffmpegVersion: string | null;
    };
}

export interface PromptLibraryItem {
    id: string;
    title: string;
    category: string;
    sceneName: string;
    durationLabel: string;
    tags: string[];
    promptText: string;
    requiresReference: boolean;
    durationSec: number;
    aspectRatio: string;
}

export interface ConfirmationAction {
    type: "approve_gate" | "generate_casting" | "run_images" | "run_videos" | "assemble_video";
    label: string;
    gate?: keyof PipelineGates;
    secondaryLabel?: string;
    secondaryType?: "approve_gate" | "generate_casting" | "run_images" | "run_videos" | "assemble_video";
    secondaryGate?: keyof PipelineGates;
}

export interface ConfirmationCardData {
    title: string;
    description: string;
    highlights: string[];
    thumbnails: Array<{
        assetId: string;
        name: string;
        url: string;
        category: string;
        mimeType: string;
    }>;
    action: ConfirmationAction;
    pipelineId?: string;
    projectId?: string;
    confirmed?: boolean;
    confirmedNote?: string;
}

export interface AssistantQuestionOption {
    id: string;
    label: string;
    hint?: string;
}

export interface AssistantQuestion {
    id: string;
    slot?: string;
    prompt: string;
    options: AssistantQuestionOption[];
    allowFreeText?: boolean;
}

export interface ChatMessage {
    id: string;
    role: "user" | "assistant";
    text: string;
    files?: Array<{ name: string; size?: number }>;
    modeLabel?: string;
    resumedStageLabel?: string;
    confirmationCard?: ConfirmationCardData;
    /** 「边问边做」关键问题：可点选项，点选后原消息收起 */
    questions?: AssistantQuestion[];
    answeredLabel?: string;
    timestamp: string;
}
