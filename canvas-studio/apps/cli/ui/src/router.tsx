import { PluginPageView } from "@infinite-canvas/workbench/components/plugins/plugin-contributions";
import { createBrowserRouter, Outlet } from "react-router-dom";

import UserLayout from "@infinite-canvas/workbench/layouts/user-layout";
import CanvasPage from "@infinite-canvas/workbench/pages/canvas";
import CanvasProjectPage from "@infinite-canvas/workbench/pages/canvas/project";
import CreatePage from "@infinite-canvas/workbench/pages/create";
import CreateHistoryPage from "@infinite-canvas/workbench/pages/create/history";
import NotFound from "@infinite-canvas/workbench/pages/not-found";

import AgentPipelinePage from "./pages/agent-pipeline-page";
import AudioStudioPage from "./pages/audio-studio-page";
import ChannelsSchedulerPage from "./pages/channels-scheduler-page";
import DramaToolboxPage from "./pages/drama-toolbox-page";
import McpConnectorPage from "./pages/mcp-connector-page";
import PromptLibraryPage from "./pages/prompt-library-page";
import ProviderCenterPage from "./pages/provider-center-page";
import StoryboardPage from "./pages/storyboard-page";
import StudioAssetsPage from "./pages/studio-assets-page";
import StudioHomePage from "./pages/studio-home-page";
import VideoStudioPage from "./pages/video-studio-page";

export const router = createBrowserRouter([
    { path: "/", element: <StudioHomePage /> },
    {
        path: "/canvas-embed/:id",
        element: (
            <div className="h-screen w-screen overflow-hidden bg-[#f8fafc]">
                <CanvasProjectPage />
            </div>
        ),
    },
    {
        element: (
            <UserLayout>
                <Outlet />
            </UserLayout>
        ),
        children: [
            { path: "/extensions/:pageId", element: <PluginPageView /> },
            { path: "/storyboard", element: <StoryboardPage /> },
            { path: "/canvas", element: <CanvasPage /> },
            { path: "/canvas/:id", element: <CanvasProjectPage /> },
            { path: "/studio-create", element: <AgentPipelinePage /> },
            { path: "/create", element: <CreatePage /> },
            { path: "/create/history", element: <CreateHistoryPage /> },
            { path: "/studio-assets", element: <StudioAssetsPage /> },
            { path: "/assets", element: <StudioAssetsPage /> },
            { path: "/prompt-library", element: <PromptLibraryPage /> },
            { path: "/prompts", element: <PromptLibraryPage /> },
            { path: "/video-studio", element: <VideoStudioPage /> },
            { path: "/audio-studio", element: <AudioStudioPage /> },
            { path: "/providers", element: <ProviderCenterPage /> },
            { path: "/channels", element: <ChannelsSchedulerPage /> },
            { path: "/toolbox", element: <DramaToolboxPage /> },
            { path: "/mcp-tools", element: <McpConnectorPage /> },
            { path: "*", element: <NotFound /> },
        ],
    },
]);
