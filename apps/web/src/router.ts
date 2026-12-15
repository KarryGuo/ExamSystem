import { createRouter, createWebHistory } from 'vue-router';
import { useStaffStore } from './stores/staff';

export const router = createRouter({
  history: createWebHistory(),
  scrollBehavior: () => ({ top: 0 }),
  routes: [
    { path: '/', name: 'landing', component: () => import('./views/Landing.vue') },
    { path: '/query', name: 'score-query', component: () => import('./views/ScoreQuery.vue') },
    { path: '/staff/login', name: 'staff-login', component: () => import('./views/StaffLogin.vue') },
    { path: '/staff/change-password', name: 'staff-change-password', component: () => import('./views/StaffChangePassword.vue') },
    { path: '/student', name: 'student-home', component: () => import('./views/student/StudentHome.vue') },
    { path: '/student/:examId/entry', name: 'student-entry', component: () => import('./views/student/Entry.vue') },
    { path: '/student/:examId/notice', name: 'student-notice', component: () => import('./views/student/Notice.vue') },
    { path: '/student/:examId/exam', name: 'student-exam', component: () => import('./views/student/Exam.vue') },
    { path: '/student/:examId/submitted', name: 'student-submitted', component: () => import('./views/student/Submitted.vue') },
    { path: '/student/:examId/result', name: 'student-result', component: () => import('./views/student/Result.vue') },
    { path: '/student/:examId/notifications', name: 'student-notifications', component: () => import('./views/student/Notifications.vue') },
    {
      path: '/teacher',
      component: () => import('./layouts/StaffLayout.vue'),
      children: [
        { path: '', redirect: '/teacher/exams' },
        { path: 'papers', component: () => import('./views/teacher/Papers.vue') },
        { path: 'papers/:paperId', component: () => import('./views/teacher/PaperDetail.vue') },
        { path: 'classes', component: () => import('./views/teacher/Classes.vue') },
        { path: 'exams', component: () => import('./views/teacher/Exams.vue') },
        { path: 'exams/:examId/monitor', component: () => import('./views/teacher/Monitor.vue') },
        { path: 'exams/:examId/grading', component: () => import('./views/teacher/Grading.vue') },
        { path: 'exams/:examId/results', component: () => import('./views/teacher/Results.vue') },
        { path: 'settings', component: () => import('./views/teacher/Settings.vue') },
      ],
    },
    {
      path: '/admin',
      component: () => import('./layouts/StaffLayout.vue'),
      children: [
        { path: '', component: () => import('./views/admin/Dashboard.vue') },
        { path: 'org', component: () => import('./views/admin/Org.vue') },
        { path: 'accounts', component: () => import('./views/admin/Accounts.vue') },
        { path: 'audit', component: () => import('./views/admin/Audit.vue') },
        { path: 'results', component: () => import('./views/admin/Results.vue') },
        { path: 'sampling', component: () => import('./views/admin/Sampling.vue') },
        { path: 'settings', component: () => import('./views/admin/Settings.vue') },
      ],
    },
    { path: '/:pathMatch(.*)*', redirect: '/' },
  ],
});

router.beforeEach(async (to) => {
  if (to.path === '/staff/change-password') {
    const staff = useStaffStore();
    const user = await staff.ensure();
    if (!user) return { path: '/staff/login', query: { next: to.fullPath } };
    return true;
  }
  if (!to.path.startsWith('/teacher') && !to.path.startsWith('/admin')) return true;
  const staff = useStaffStore();
  const user = await staff.ensure();
  if (!user) return { path: '/staff/login', query: { next: to.fullPath } };
  if (user.mustChangePassword) return { path: '/staff/change-password', query: { next: to.fullPath } };
  if (to.path.startsWith('/admin') && !staff.isAdmin) return { path: '/teacher/exams' };
  return true;
});
