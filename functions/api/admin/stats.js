import { getSession, jsonResponse, ensureApplicationsReviewedByColumn } from '../../utils.js';

export async function onRequestGet({ request, env }) {
  const session = await getSession(request, env);
  if (!session || session.user_type !== 'admin') {
    return jsonResponse({ error: 'Admin access required' }, 401);
  }

  await ensureApplicationsReviewedByColumn(env);

  const usersCount = (await env.DB.prepare('SELECT COUNT(*) as c FROM users').first()).c;
  const appsCount = (await env.DB.prepare('SELECT COUNT(*) as c FROM applications').first()).c;
  const pending = (await env.DB.prepare('SELECT COUNT(*) as c FROM applications WHERE status = "pending"').first()).c;
  const approved = (await env.DB.prepare('SELECT COUNT(*) as c FROM applications WHERE status = "approved"').first()).c;
  const rejected = (await env.DB.prepare('SELECT COUNT(*) as c FROM applications WHERE status = "rejected"').first()).c;
  const rev = await env.DB.prepare('SELECT SUM(payment_amount) as total FROM applications WHERE payment_status = "paid"').first();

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
