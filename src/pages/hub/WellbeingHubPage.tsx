import { lazy } from "react";
import { HeartPulse, Compass, BarChart3, Sparkles } from "lucide-react";
import TabHubPage, { type HubTab } from "@/components/hub/TabHubPage";

const MentalHealthPage = lazy(() => import("@/pages/student/MentalHealthPage"));
const CareerAptitudePage = lazy(() => import("@/pages/student/CareerAptitudePage"));
const WellbeingDashboard = lazy(() => import("@/components/wellbeing/WellbeingDashboard"));

export default function WellbeingHubPage() {
  const tabs: HubTab[] = [
    { key: "mental", label: "เช็คใจ (สุขภาพจิต)", icon: HeartPulse, Component: MentalHealthPage, moduleKey: "wellbeing" },
    { key: "career", label: "ค้นหาแววอาชีพ", icon: Compass, Component: CareerAptitudePage, moduleKey: "wellbeing" },
    { key: "dashboard", label: "แดชบอร์ดติดตาม", icon: BarChart3, Component: WellbeingDashboard, roles: ["admin", "director", "teacher"], moduleKey: "wellbeing" },
  ];

  return (
    <TabHubPage
      title="สุขภาพใจและแววอาชีพนักเรียน"
      subtitle="แบบประเมินสุขภาพจิตตามมาตรฐานกรมสุขภาพจิต และแบบวัดแววความสามารถ 8 ด้านตามแนวทางกระทรวงศึกษาธิการ"
      icon={Sparkles}
      tabs={tabs}
    />
  );
}
