// Registry of toggleable modules. Admin can disable any of these.
// Core modules (Home, Profile, Users, System Settings, Hub, Academic Management,
// Students DMC, Module Toggles itself, Auth) are NOT listed here and cannot be disabled.

export type ModuleGroup =
  | "academic"
  | "student"
  | "general"
  | "finance"
  | "hr"
  | "integrations"
  | "extras";

export type ModuleDef = {
  key: string;
  /** Thai label */
  label: string;
  /** English label */
  labelEn: string;
  /** Short description (Thai) */
  desc: string;
  group: ModuleGroup;
  /** Route prefixes — any pathname starting with one of these belongs to this module */
  urlPrefixes: string[];
  /** Default to enabled when not configured */
  defaultEnabled?: boolean;
};

export const MODULES: ModuleDef[] = [
  // วิชาการ
  { key: "pp2", label: "ปพ.2 ประกาศนียบัตร", labelEn: "PP.2 Certificate", desc: "ออกใบประกาศนียบัตรผู้สำเร็จการศึกษา", group: "academic", urlPrefixes: ["/dashboard/academic/certificate"] },
  { key: "pp3", label: "ปพ.3 รายงานผู้สำเร็จ", labelEn: "PP.3 Graduation Report", desc: "แบบรายงานผู้สำเร็จการศึกษา", group: "academic", urlPrefixes: ["/dashboard/academic/pp3"] },
  { key: "pp4", label: "ปพ.4 คุณลักษณะ", labelEn: "PP.4 Character Record", desc: "แบบแสดงผลการพัฒนาคุณลักษณะอันพึงประสงค์", group: "academic", urlPrefixes: ["/dashboard/academic/pp4"] },
  { key: "pp5", label: "ปพ.5 บันทึกคะแนน", labelEn: "PP.5 Grade Book", desc: "บันทึกคะแนนและผลการเรียนรายวิชา", group: "academic", urlPrefixes: ["/dashboard/academic/pp5"] },
  { key: "pp6", label: "ปพ.6 รายงานพัฒนาการ", labelEn: "PP.6 Development Report", desc: "รายงานผลการพัฒนาผู้เรียนรายภาคเรียน", group: "academic", urlPrefixes: ["/dashboard/academic/pp6"] },
  { key: "pp7", label: "ปพ.7 ใบรับรอง", labelEn: "PP.7 Certificate", desc: "ใบรับรองผลการศึกษา", group: "academic", urlPrefixes: ["/dashboard/academic/pp7"] },
  { key: "pp8", label: "ปพ.8 ระเบียนสะสม", labelEn: "PP.8 Cumulative Record", desc: "ระเบียนสะสมรายบุคคล", group: "academic", urlPrefixes: ["/dashboard/academic/pp8"] },
  { key: "transcript", label: "ปพ.1 ผลการเรียน", labelEn: "PP.1 Transcript", desc: "ระเบียนแสดงผลการเรียนรายบุคคล", group: "academic", urlPrefixes: ["/dashboard/academic/transcript"] },
  { key: "schedule", label: "ตารางเรียน-ตารางสอน", labelEn: "Schedule", desc: "ตารางเรียนรายห้องและตารางสอนรายครู", group: "academic", urlPrefixes: ["/dashboard/academic/schedule"] },
  { key: "homework", label: "การบ้าน", labelEn: "Homework", desc: "มอบหมายและตรวจการบ้านออนไลน์", group: "academic", urlPrefixes: ["/dashboard/homework"] },
  { key: "exam_ocr", label: "ข้อสอบ (OCR)", labelEn: "Exam System", desc: "สแกนและตรวจข้อสอบอัตโนมัติ", group: "academic", urlPrefixes: ["/dashboard/exam"] },
  { key: "score_status", label: "สถานะส่งคะแนน", labelEn: "Score Status", desc: "ติดตามการส่งคะแนนรายวิชาตามภาคเรียน", group: "academic", urlPrefixes: ["/dashboard/academic/score-status"] },
  { key: "grade_lock", label: "ล็อกผลการเรียน", labelEn: "Grade Lock", desc: "เปิด-ปิดการแก้ไขคะแนนรายภาคเรียน", group: "academic", urlPrefixes: ["/dashboard/academic/grade-lock"] },
  { key: "test_scores", label: "ผลสอบระดับชาติ", labelEn: "Test Scores", desc: "ผลสอบ O-NET/NT/RT", group: "academic", urlPrefixes: ["/dashboard/admin/test-scores"] },
  { key: "calendar", label: "ปฏิทินวิชาการ", labelEn: "Academic Calendar", desc: "ปฏิทินกิจกรรมและกำหนดการวิชาการ", group: "academic", urlPrefixes: ["/dashboard/academic/calendar"] },

  // กิจการนักเรียน
  { key: "attendance", label: "เช็คชื่อการมาเรียน", labelEn: "Attendance", desc: "บันทึกการมาเรียนรายวัน/รายคาบ", group: "student", urlPrefixes: ["/dashboard/student/attendance"] },
  { key: "behavior", label: "พฤติกรรมนักเรียน", labelEn: "Behavior", desc: "บันทึกพฤติกรรมและคะแนนความประพฤติ", group: "student", urlPrefixes: ["/dashboard/student/behavior"] },
  { key: "leave_student", label: "ใบลานักเรียน", labelEn: "Student Leave", desc: "ยื่นและอนุมัติใบลานักเรียน", group: "student", urlPrefixes: ["/dashboard/student/leave"] },
  { key: "screening", label: "คัดกรองนักเรียน", labelEn: "Screening", desc: "คัดกรองด้าน SDQ/EQ", group: "student", urlPrefixes: ["/dashboard/student/screening"] },
  { key: "homeroom", label: "โฮมรูม", labelEn: "Homeroom", desc: "บันทึกกิจกรรมโฮมรูมประจำวัน", group: "student", urlPrefixes: ["/dashboard/student/homeroom"] },
  { key: "sdq", label: "SDQ", labelEn: "SDQ", desc: "แบบประเมินจุดแข็ง-จุดอ่อน", group: "student", urlPrefixes: ["/dashboard/student/sdq"] },
  { key: "home_visit", label: "เยี่ยมบ้าน", labelEn: "Home Visit", desc: "บันทึกการเยี่ยมบ้านนักเรียน", group: "student", urlPrefixes: ["/dashboard/student/home-visit"] },
  { key: "face_scan", label: "สแกนหน้าเช็คชื่อ", labelEn: "Face Check-in", desc: "เช็คชื่อด้วยใบหน้า/QR แจ้ง LINE ผู้ปกครอง", group: "student", urlPrefixes: ["/dashboard/student/face-scan"] },
  { key: "mobile_qr_scan", label: "สแกน QR (มือถือ)", labelEn: "Mobile QR Scan", desc: "สแกน QR นักเรียนบนมือถือ — รองรับออฟไลน์", group: "student", urlPrefixes: ["/dashboard/staff/mobile-qr-scan"] },
  { key: "health_trend", label: "แนวโน้มสุขภาพ", labelEn: "Health Trend", desc: "กราฟพัฒนาการสุขภาพนักเรียน", group: "student", urlPrefixes: ["/dashboard/student/health-trend"] },
  { key: "eform_inbox", label: "กล่อง E-Form", labelEn: "E-Form Inbox", desc: "อ่านและลงนามเอกสารที่ได้รับ", group: "student", urlPrefixes: ["/dashboard/eform-inbox"] },

  // บริหารทั่วไป
  { key: "news", label: "ข่าวสาร", labelEn: "News", desc: "ข่าวและประกาศประชาสัมพันธ์", group: "general", urlPrefixes: ["/dashboard/admin/news"] },
  { key: "documents", label: "สารบรรณ", labelEn: "Documents", desc: "หนังสือราชการรับ-ส่ง", group: "general", urlPrefixes: ["/dashboard/admin/document", "/dashboard/admin/document-templates", "/dashboard/documents/fill", "/dashboard/documents/masters"] },
  { key: "eform", label: "E-Form", labelEn: "E-Form", desc: "แบบฟอร์มอิเล็กทรอนิกส์", group: "general", urlPrefixes: ["/dashboard/admin/eform", "/dashboard/admin/eform-templates"] },
  { key: "vaccine", label: "วัคซีน", labelEn: "Vaccine", desc: "บันทึกการรับวัคซีน", group: "general", urlPrefixes: ["/dashboard/admin/vaccine"] },
  { key: "lunch", label: "อาหารกลางวัน", labelEn: "Lunch", desc: "เมนูและงบอาหารกลางวัน", group: "general", urlPrefixes: ["/dashboard/admin/school-lunch"] },
  { key: "milk", label: "นมโรงเรียน", labelEn: "School Milk", desc: "โครงการอาหารเสริม (นม)", group: "general", urlPrefixes: ["/dashboard/admin/school-milk"] },
  { key: "pdca", label: "แผนปฏิบัติการ PDCA", labelEn: "Action Plan", desc: "วงจร Plan-Do-Check-Act", group: "general", urlPrefixes: ["/dashboard/admin/action-plan"] },
  { key: "emergency", label: "แจ้งเหตุฉุกเฉิน", labelEn: "Emergency", desc: "ประกาศเหตุฉุกเฉิน", group: "general", urlPrefixes: ["/dashboard/admin/emergency", "/dashboard/emergency"] },

  // งบประมาณและพัสดุ
  { key: "budget", label: "งบประมาณและบัญชี", labelEn: "Budget", desc: "บริหารงบประมาณและบัญชี", group: "finance", urlPrefixes: ["/dashboard/finance/budget"] },
  { key: "procurement", label: "จัดซื้อจัดจ้าง", labelEn: "Procurement", desc: "จัดซื้อจัดจ้าง e-GP", group: "finance", urlPrefixes: ["/dashboard/finance/procurement"] },
  { key: "assets", label: "ทะเบียนพัสดุ", labelEn: "Assets", desc: "ทะเบียนพัสดุและครุภัณฑ์", group: "finance", urlPrefixes: ["/dashboard/finance/assets"] },
  { key: "subsidy", label: "เงินอุดหนุน", labelEn: "Subsidies", desc: "เงินอุดหนุนรายหัวนักเรียน", group: "finance", urlPrefixes: ["/dashboard/finance/subsidy"] },

  { key: "pp_docs", label: "เอกสาร ปพ.3/7/8", labelEn: "PP Docs", desc: "รวมเอกสาร ปพ.3 ปพ.7 ปพ.8", group: "academic", urlPrefixes: ["/dashboard/academic/pp-docs"] },
  { key: "grade_remediation", label: "แก้ 0 ร มส", labelEn: "Grade Remediation", desc: "ติดตามแก้ผลการเรียน 0 ร มส", group: "academic", urlPrefixes: ["/dashboard/academic/grade-remediation"] },
  { key: "probation", label: "พักการเรียน", labelEn: "Probation", desc: "บันทึกนักเรียนพักการเรียน", group: "academic", urlPrefixes: ["/dashboard/academic/probation"] },
  { key: "lesson_plans", label: "แผนการจัดการเรียนรู้", labelEn: "Lesson Plans", desc: "แผนการสอนรายวิชา", group: "academic", urlPrefixes: ["/dashboard/academic/lesson-plans"] },
  { key: "logbook", label: "บันทึกหลังการสอน", labelEn: "Teaching Log", desc: "บันทึกหลังการสอนของครู", group: "academic", urlPrefixes: ["/dashboard/academic/logbook"] },
  { key: "teaching_hub", label: "ศูนย์งานสอน", labelEn: "Teaching Hub", desc: "รวมงานสอนของครู", group: "academic", urlPrefixes: ["/dashboard/academic/teaching-hub"] },
  { key: "alumni", label: "ทะเบียนศิษย์เก่า", labelEn: "Alumni", desc: "ข้อมูลศิษย์เก่า", group: "academic", urlPrefixes: ["/dashboard/academic/alumni"] },
  { key: "learning_center", label: "จองห้อง/ศูนย์การเรียนรู้", labelEn: "Room Booking", desc: "จองห้องและตารางการใช้งาน", group: "academic", urlPrefixes: ["/dashboard/academic/learning-center", "/dashboard/admin/special-rooms"] },
  { key: "sar", label: "รายงาน SAR", labelEn: "SAR", desc: "รายงานการประเมินตนเอง", group: "academic", urlPrefixes: ["/dashboard/admin/sar"] },
  { key: "offsite_trips", label: "พานักเรียนออกนอกพื้นที่", labelEn: "Offsite Trips", desc: "ขออนุญาตพานักเรียนออกนอกสถานที่", group: "student", urlPrefixes: ["/dashboard/student/offsite-trips"] },
  { key: "student_health", label: "งานอนามัย", labelEn: "Student Health", desc: "อนามัยและคัดกรองนักเรียน", group: "student", urlPrefixes: ["/dashboard/hub/student-health"] },
  { key: "wellbeing", label: "เช็คใจ & แววอาชีพ", labelEn: "Wellbeing", desc: "สุขภาพจิตและแววอาชีพ", group: "student", urlPrefixes: ["/dashboard/hub/wellbeing"] },
  { key: "my_face", label: "ลงทะเบียนใบหน้าของฉัน", labelEn: "My Face", desc: "นักเรียนลงทะเบียนใบหน้าเอง", group: "student", urlPrefixes: ["/dashboard/student/my-face"] },
  { key: "early_warning", label: "แจ้งเตือนเสี่ยง", labelEn: "Early Warning", desc: "นักเรียนกลุ่มเสี่ยง", group: "student", urlPrefixes: ["/dashboard/admin/early-warning"] },
  { key: "feed", label: "ประชาสัมพันธ์ออนไลน์", labelEn: "Feed", desc: "ฟีดประชาสัมพันธ์ภายใน", group: "general", urlPrefixes: ["/dashboard/feed"] },
  { key: "inbox", label: "กล่องข้อความ", labelEn: "Inbox", desc: "กล่องงาน/ข้อความ", group: "general", urlPrefixes: ["/dashboard/inbox"] },
  { key: "staff_tasks", label: "สั่งงานบุคลากร", labelEn: "Staff Tasks", desc: "มอบหมายงานบุคลากร", group: "general", urlPrefixes: ["/dashboard/admin/staff-tasks"] },
  { key: "projects", label: "โครงการ", labelEn: "Projects", desc: "ศูนย์รวมโครงการของโรงเรียน", group: "general", urlPrefixes: ["/dashboard/projects/hub"] },
  { key: "smsc", label: "SMSC", labelEn: "SMSC", desc: "ระบบข้อมูลโรงเรียน SMSC", group: "integrations", urlPrefixes: ["/dashboard/admin/smsc"] },
  { key: "reports", label: "สร้างรายงาน & แนวโน้ม", labelEn: "Reports & Trends", desc: "ตัวสร้างรายงานและวิเคราะห์แนวโน้ม", group: "integrations", urlPrefixes: ["/dashboard/admin/report-builder", "/dashboard/admin/trend-analytics"] },
  { key: "duty", label: "ครูเวรประจำวัน", labelEn: "Duty", desc: "ตารางและบันทึกครูเวร", group: "general", urlPrefixes: ["/dashboard/admin/duty-teachers"] },
  { key: "observation", label: "สังเกตการสอน / ศน.", labelEn: "Observation", desc: "บัญชีผู้สังเกตการณ์และสังเกตการสอน", group: "general", urlPrefixes: ["/dashboard/admin/observation", "/dashboard/admin/observation-sessions"] },

  // บุคลากร (HR)
  { key: "hr_personnel", label: "ทะเบียนบุคลากร", labelEn: "Personnel", desc: "ทะเบียนประวัติบุคลากร", group: "hr", urlPrefixes: ["/dashboard/hr/personnel"] },
  { key: "hr_org_chart", label: "โครงสร้างองค์กร", labelEn: "Org Chart", desc: "แผนผังโครงสร้างการบริหารโรงเรียน", group: "hr", urlPrefixes: ["/dashboard/hr/org-chart"] },
  { key: "hr_attendance", label: "การมาทำงานครู", labelEn: "Staff Attendance", desc: "สรุปการมาปฏิบัติงานของบุคลากร", group: "hr", urlPrefixes: ["/dashboard/hr/attendance-dashboard"] },
  { key: "time_clock", label: "ลงเวลาทำงาน", labelEn: "Time Clock", desc: "บันทึกเวลาเข้า-ออกงาน", group: "hr", urlPrefixes: ["/dashboard/hr/time-clock"] },
  { key: "daily_work_log", label: "รายงานการปฏิบัติหน้าที่", labelEn: "Daily Work Reports", desc: "ขอบเขตงานส่วนตัว บันทึกรายวันและรายงานรายเดือน", group: "hr", urlPrefixes: ["/dashboard/hr/daily-work-log"] },
  { key: "dpa", label: "วPA / DPA", labelEn: "vPA / DPA", desc: "ประเมินวิทยฐานะข้าราชการครู", group: "hr", urlPrefixes: ["/dashboard/hr/evaluation"] },
  { key: "salary", label: "เงินเดือน", labelEn: "Salary", desc: "เงินเดือนและสวัสดิการบุคลากร", group: "hr", urlPrefixes: ["/dashboard/hr/salary"] },
  { key: "id_plan", label: "ID Plan", labelEn: "ID Plan", desc: "แผนพัฒนาตนเองรายบุคคล", group: "hr", urlPrefixes: ["/dashboard/hr/id-plan"] },
  { key: "disc", label: "DISC", labelEn: "DISC", desc: "ประเมินบุคลิกภาพแบบ DISC", group: "hr", urlPrefixes: ["/dashboard/hr/assessment"] },
  { key: "staff_leave", label: "ใบลาบุคลากร", labelEn: "Staff Leave", desc: "ยื่นและอนุมัติใบลาบุคลากร", group: "hr", urlPrefixes: ["/dashboard/hr/leave", "/dashboard/hr/leave-balance"] },
  { key: "substitute", label: "สอนแทน", labelEn: "Substitute", desc: "มอบหมายและติดตามการสอนแทน", group: "hr", urlPrefixes: ["/dashboard/hr/substitute"] },
  { key: "teacher_credentials", label: "บัญชีเข้าสู่ระบบครู", labelEn: "Teacher Credentials", desc: "จัดการบัญชีและรหัสผ่านครู", group: "hr", urlPrefixes: ["/dashboard/admin/teacher-credentials"] },
  { key: "hub_hr", label: "ศูนย์งานบุคลากร (HR)", labelEn: "HR Hub", desc: "หน้ารวมงานบุคลากร โครงสร้าง การลา และเงินเดือน", group: "hr", urlPrefixes: ["/dashboard/hub/hr"] },

  // ศูนย์รวม (Hubs)
  { key: "hub_documents", label: "ศูนย์งานสารบรรณและประกาศ", labelEn: "Documents Hub", desc: "หน้ารวมข่าว หนังสือราชการ E-Form และแจ้งเหตุฉุกเฉิน", group: "general", urlPrefixes: ["/dashboard/hub/documents"] },
  { key: "hub_finance", label: "ศูนย์งานการเงินและพัสดุ", labelEn: "Finance Hub", desc: "หน้ารวมงบประมาณ จัดซื้อ พัสดุ เงินอุดหนุน และโครงการ", group: "finance", urlPrefixes: ["/dashboard/hub/finance"] },

  // การเชื่อมต่อและเครื่องมือ
  { key: "cms", label: "เว็บไซต์ (CMS)", labelEn: "Website CMS", desc: "จัดการเนื้อหาเว็บไซต์โรงเรียน", group: "integrations", urlPrefixes: ["/dashboard/admin/cms"] },
  { key: "school_info", label: "ข้อมูลพื้นฐานโรงเรียน (CMS)", labelEn: "School Info CMS", desc: "จัดการประวัติ วิสัยทัศน์ และข้อมูลติดต่อโรงเรียน", group: "integrations", urlPrefixes: ["/dashboard/admin/school-info"] },
  { key: "system_settings", label: "ตั้งค่าระบบ & Cloud", labelEn: "System Settings", desc: "การตั้งค่าระบบและบริการ Cloud", group: "integrations", urlPrefixes: ["/dashboard/admin/system-settings"] },
  { key: "dashboard_shortcuts", label: "ปุ่มลัด Dashboard", labelEn: "Dashboard Shortcuts", desc: "จัดการปุ่มลัดบนหน้าแรก Dashboard", group: "integrations", urlPrefixes: ["/dashboard/admin/dashboard-shortcuts"] },
  { key: "hub_communications", label: "ศูนย์ช่องทางการแจ้งเตือน", labelEn: "Communications Hub", desc: "หน้ารวม Google Chat, LINE OA และ Social Wall", group: "integrations", urlPrefixes: ["/dashboard/hub/communications"] },
  { key: "hub_admin_reports", label: "ศูนย์ระบบและรายงานผู้ดูแล", labelEn: "Admin Reports Hub", desc: "หน้ารวมอัปเดต Audit Log ผลสอบ และมาตรฐาน สมศ.", group: "integrations", urlPrefixes: ["/dashboard/hub/admin-reports"] },
  { key: "line", label: "LINE OA", labelEn: "LINE OA", desc: "แจ้งเตือน/แชทบอทผ่าน LINE OA", group: "integrations", urlPrefixes: ["/dashboard/admin/line-settings"] },
  { key: "google_chat", label: "Google Chat", labelEn: "Google Chat", desc: "Webhook แจ้งเตือน Google Chat", group: "integrations", urlPrefixes: ["/dashboard/admin/webhooks"] },
  { key: "audit_log", label: "Audit Log", labelEn: "Audit Log", desc: "บันทึกการใช้งานระบบ", group: "integrations", urlPrefixes: ["/dashboard/admin/audit-log"] },
  { key: "system_health", label: "สุขภาพระบบ", labelEn: "System Health", desc: "สถานะ AI, ผู้ใช้ออนไลน์, error logs", group: "integrations", urlPrefixes: ["/dashboard/admin/system-health"] },
  { key: "role_troubleshoot", label: "ตรวจสิทธิ์ตาราง", labelEn: "Role Troubleshoot", desc: "ทดสอบว่า role ปัจจุบันอ่านแต่ละตารางได้หรือไม่", group: "integrations", urlPrefixes: ["/dashboard/admin/role-troubleshoot"] },
  { key: "rls_audit", label: "ตรวจสถานะ RLS", labelEn: "RLS Audit", desc: "สรุปว่าตารางไหนมี policy อ่าน/เพิ่ม/แก้/ลบครบ", group: "integrations", urlPrefixes: ["/dashboard/admin/rls-audit"] },
  { key: "database_schema", label: "คู่มือ & โครงสร้าง DB", labelEn: "Database Schema", desc: "ดูตาราง/คอลัมน์ พร้อมคู่มือเรียกใช้ API จากภายนอก", group: "integrations", urlPrefixes: ["/dashboard/admin/database-schema"] },
  { key: "bulk_ops", label: "ทำทีละหลายคน (Bulk)", labelEn: "Bulk Ops", desc: "นำเข้า/แก้ไขข้อมูลทีละมาก", group: "integrations", urlPrefixes: ["/dashboard/admin/bulk-operations"] },
  { key: "id_cards", label: "บัตรประจำตัว", labelEn: "ID Cards", desc: "พิมพ์บัตรนักเรียนและบุคลากร", group: "integrations", urlPrefixes: ["/dashboard/admin/id-card", "/dashboard/admin/qr"] },
  { key: "print_center", label: "ศูนย์งานพิมพ์", labelEn: "Print Center", desc: "พิมพ์เอกสารและบัตรรวมศูนย์", group: "integrations", urlPrefixes: ["/dashboard/admin/print-center", "/dashboard/admin/print-templates", "/dashboard/admin/print-preview"] },
  { key: "field_visibility", label: "การแสดงข้อมูลโปรไฟล์", labelEn: "Field Visibility", desc: "ควบคุมการแสดงฟิลด์โปรไฟล์", group: "integrations", urlPrefixes: ["/dashboard/admin/field-visibility"] },
  { key: "school_location", label: "ตำแหน่งโรงเรียน", labelEn: "School Location", desc: "พิกัด GPS สำหรับลงเวลา", group: "integrations", urlPrefixes: ["/dashboard/admin/school-location"] },
  { key: "social_feed", label: "Social Wall (Facebook)", labelEn: "Social Wall", desc: "ดึงโพสต์จาก Facebook Page", group: "integrations", urlPrefixes: ["/dashboard/admin/social-feed"] },
  { key: "ai_integrations", label: "API & AI", labelEn: "API & AI", desc: "Secrets ผู้ให้บริการ AI และคีย์พูล", group: "integrations", urlPrefixes: ["/dashboard/admin/api-keys", "/dashboard/admin/ai-integrations", "/dashboard/admin/ai-providers", "/dashboard/admin/ai-key-pool", "/dashboard/admin/secrets", "/dashboard/admin/ai-import", "/dashboard/admin/ai-analytics"] },
  { key: "backup_external", label: "สำรองข้อมูลภายนอก", labelEn: "External Backup", desc: "Backup ไป Google Drive/S3", group: "integrations", urlPrefixes: ["/dashboard/admin/backup-external"] },
  { key: "backup_center", label: "Backup & Migration Center", labelEn: "Backup & Migration", desc: "สำรอง/กู้คืน/ย้ายระบบทั้งหมด — 1 คลิก", group: "integrations", urlPrefixes: ["/dashboard/admin/backup-center"] },

  { key: "kiosk", label: "ตู้ Kiosk / Smart Gate", labelEn: "Kiosk", desc: "ติดตั้งและสถานะตู้สแกนหน้าประตู", group: "integrations", urlPrefixes: ["/dashboard/admin/facegate", "/dashboard/admin/kiosk-setup", "/dashboard/admin/kiosk-health", "/dashboard/admin/smart-gate"] },
  { key: "safe_browser", label: "Safe Browser & เฝ้าจอ", labelEn: "Safe Browser", desc: "เบราว์เซอร์ปลอดภัย นโยบาย และเฝ้าดูหน้าจอ", group: "integrations", urlPrefixes: ["/dashboard/browser", "/dashboard/admin/browser-shortcuts", "/dashboard/admin/browser-policy", "/dashboard/admin/monitor", "/dashboard/monitor"] },
  { key: "google_drive", label: "Google Drive / Office", labelEn: "Drive & Office", desc: "Drive ส่วนตัวและชุดเอกสาร Office", group: "integrations", urlPrefixes: ["/dashboard/my-drive", "/dashboard/office"] },
  { key: "line_vault", label: "LINE Vault", labelEn: "LINE Vault", desc: "คลังไฟล์จาก LINE OA", group: "integrations", urlPrefixes: ["/dashboard/line-vault"] },
  { key: "bigdata", label: "BigData / คุณภาพข้อมูล", labelEn: "BigData", desc: "วิเคราะห์และตรวจความสมบูรณ์ข้อมูล", group: "integrations", urlPrefixes: ["/dashboard/admin/bigdata", "/dashboard/admin/data-quality"] },
  { key: "data_archive", label: "จัดเก็บ/สำรองข้อมูล (Drive)", labelEn: "Data Archive", desc: "ย้ายข้อมูลเก่าไป Google Drive", group: "integrations", urlPrefixes: ["/dashboard/admin/data-archive"] },

  // โมดูลเสริม
  { key: "help", label: "ศูนย์ช่วยเหลือ", labelEn: "Help Center", desc: "คู่มือ FAQ และวิธีใช้งาน", group: "extras", urlPrefixes: ["/dashboard/help", "/help"] },
  { key: "garbage", label: "ธนาคารขยะ", labelEn: "Garbage Bank", desc: "สะสมแต้มขยะรีไซเคิลและของรางวัล", group: "extras", urlPrefixes: ["/dashboard/garbage", "/dashboard/hub/garbage"] },
  { key: "ict_loans", label: "ยืม-คืน ICT", labelEn: "ICT Loans", desc: "ยืม-คืนอุปกรณ์ ICT", group: "extras", urlPrefixes: ["/dashboard/admin/ict-catalog", "/dashboard/admin/ict-loans", "/dashboard/admin/ict-loan-history", "/dashboard/admin/ict-devices", "/dashboard/admin/ict-loan-report"] },
  { key: "portfolio", label: "แฟ้มสะสมผลงาน", labelEn: "Portfolio", desc: "แฟ้มผลงานนักเรียน/ครู", group: "extras", urlPrefixes: ["/dashboard/portfolio"] },
  { key: "members", label: "ทำเนียบสมาชิก", labelEn: "Members", desc: "รายชื่อบุคลากรและนักเรียน", group: "extras", urlPrefixes: ["/dashboard/members"] },
  { key: "padlet", label: "กระดานโน้ต (Padlet)", labelEn: "Padlet", desc: "กระดานแปะโน้ตร่วมกัน", group: "extras", urlPrefixes: ["/dashboard/padlet"] },
  { key: "games", label: "ศูนย์เกมการเรียนรู้", labelEn: "Games", desc: "เกมการเรียนรู้", group: "extras", urlPrefixes: ["/dashboard/hub/games", "/dashboard/games"] },
  { key: "activities", label: "กิจกรรมและการแข่งขัน", labelEn: "Activities", desc: "กิจกรรม แข่งขัน จัดสาย", group: "extras", urlPrefixes: ["/dashboard/activities"] },
  { key: "certificates", label: "เกียรติบัตร", labelEn: "Certificates", desc: "ออกเกียรติบัตร", group: "extras", urlPrefixes: ["/dashboard/certificates"] },
  { key: "ar", label: "งาน AR", labelEn: "AR", desc: "สื่อการเรียนรู้ AR", group: "extras", urlPrefixes: ["/dashboard/admin/ar"] },
];

export const GROUP_LABELS: Record<ModuleGroup, { th: string; en: string }> = {
  academic: { th: "วิชาการ / เอกสาร ปพ.", en: "Academic / PP Documents" },
  student: { th: "กิจการนักเรียน", en: "Student Affairs" },
  general: { th: "บริหารทั่วไป", en: "General Admin" },
  finance: { th: "งบประมาณและพัสดุ", en: "Budget & Assets" },
  hr: { th: "บุคลากร (HR)", en: "HR" },
  integrations: { th: "การเชื่อมต่อและเครื่องมือ", en: "Integrations & Tools" },
  extras: { th: "โมดูลเสริม", en: "Extra Modules" },
};

const URL_TO_KEY_CACHE = new Map<string, string | null>();

/** Find which module key (if any) owns this pathname. Returns null for core/uncovered routes. */
export function getModuleKeyForPath(rawPath: string): string | null {
  const pathname = rawPath.split(/[?#]/)[0].replace(/\/+$/, "") || "/";
  if (URL_TO_KEY_CACHE.has(pathname)) return URL_TO_KEY_CACHE.get(pathname)!;
  let best: { key: string; len: number } | null = null;
  for (const m of MODULES) {
    for (const p of m.urlPrefixes) {
      if (pathname === p || pathname.startsWith(p + "/")) {
        if (!best || p.length > best.len) best = { key: m.key, len: p.length };
      }
    }
  }
  const result = best?.key ?? null;
  URL_TO_KEY_CACHE.set(pathname, result);
  return result;
}
