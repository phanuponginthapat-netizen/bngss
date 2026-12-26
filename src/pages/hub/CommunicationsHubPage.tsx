import { lazy } from "react";
import { MessageSquare, Share2 } from "lucide-react";
import TabHubPage from "@/components/hub/TabHubPage";

const WebhookManagementPage = lazy(() => import("@/pages/admin/WebhookManagementPage"));
const LineSettingsPage = lazy(() => import("@/pages/admin/LineSettingsPage"));
const SocialFeedPage = lazy(() => import("@/pages/admin/SocialFeedPage"));

export default function CommunicationsHubPage() {
  return (
    <TabHubPage
      title="ช่องทางการแจ้งเตือน"
      subtitle="Google Chat · LINE OA · Social Wall — จัดการที่เดียว"
      icon={Share2}
      tabs={[
        { key: "webhooks", label: "Webhooks (Google Chat/LINE)", icon: MessageSquare, Component: WebhookManagementPage, roles: ["admin", "director"], hideForObserver: true, moduleKey: "google_chat" },
        { key: "line", label: "บัญชี LINE OA", icon: MessageSquare, Component: LineSettingsPage, roles: ["admin", "director"], hideForObserver: true, moduleKey: "line" },
        { key: "social", label: "Social Wall (Facebook)", icon: MessageSquare, Component: SocialFeedPage, roles: ["admin", "director"], moduleKey: "social_feed" },
      ]}
    />
  );
}
