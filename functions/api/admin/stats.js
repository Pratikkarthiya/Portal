import { getSession, jsonResponse, ensureApplicationsReviewedByColumn } from '../../utils.js';

export async function onRequestGet({ request, env }) {
  const session = await getSession(request, env);
  if (!session || session.user_type !== 'admin') {
    return jsonResponse({ error: 'Admin access required' }, 401);
  }

  await ensureApplicationsReviewedByColumn(env);

  const usersCount = (await env.DB.prepare('SELECT COUNT(*) as c FROM users').first()).c;
  const appStats = await env.DB.prepare(`SELECT COUNT(*) as totalApplications, SUM(CASE WHEN status = 'pending' THEN 1 ELSE 0 END) as pending, SUM(CASE WHEN status = 'approved' THEN 1 ELSE 0 END) as approved, SUM(CASE WHEN status = 'rejected' THEN 1 ELSE 0 END) as rejected, SUM(CASE WHEN payment_status = 'paid' THEN payment_amount ELSE 0 END) as totalRevenue FROM applications`).first(); const appsCount = appStats?.totalApplications || 0; const pending = appStats?.pending || 0; const approved = appStats?.approved || 0; const rejected = appStats?.rejected || 0; const rev = { total: appStats?.totalRevenue || 0 };

  const { results: operatorBreakdown } = await env.DB.prepare(`
    SELECT reviewed_by,
           COUNT(*) as total,
           SUM(CASE WHEN status = 'approved' THEN 1 ELSE 0 END) as approved,
           SUM(CASE WHEN status = 'processing' THEN 1 ELSE 0 END) as processing,
           SUM(CASE WHEN status = 'correction' THEN 1 ELSE 0 END) as correction,
           SUM(CASE WHEN status = 'rejected' THEN 1 ELSE 0 END) as rejected,
           SUM(CASE WHEN status = 'approved' AND date(reviewed_at, '+330 minutes') = date('now', '+330 minutes') THEN 1 ELSE 0 END) as approved_today
    FROM applications
    WHERE reviewed_by IS NOT NULL AND reviewed_by != ''
    GROUP BY reviewed_by
    ORDER BY approved DESC, total DESC
  `).all();

  return jsonResponse({
    totalUsers: usersCount,
    totalApplications: appsCount,
    pending,
    approved,
    rejected,
    totalRevenue: rev && rev.total ? rev.total : 0,
    operatorBreakdown: operatorBreakdown || []
  });
}
