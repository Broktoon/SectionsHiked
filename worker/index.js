// The only server-side code. The site itself is the static files in public/,
// which Cloudflare serves without running this.
//
// DAILY CHECK. Supabase's free plan pauses a project after about a week without
// activity, and then nobody can sign in. Once a day (the cron in wrangler.toml)
// this asks the production database one small question. It asks whether a
// username is free, because that is a real query that needs no sign-in and
// reads nobody's data. "daily-check" is never registered by this.
//
// A failed run shows in the Cloudflare dashboard, on the Worker, under Logs.
// Cloudflare runs crons only on the deployed version (main), never on previews.

// Production, as in public/js/auth.js. The key is public by design.
const SUPABASE_URL = 'https://bmgkdgrhqjclgbqhhfaz.supabase.co';
const SUPABASE_KEY = 'sb_publishable_bkuKkyfCXK5YPhLjyEIkYg_JoN14xau';

const ATTEMPTS = 3;
const WAIT_MS = 20000;

export async function dailyCheck(fetchFn = fetch, waitMs = WAIT_MS) {
  let problem;
  for (let attempt = 1; attempt <= ATTEMPTS; attempt++) {
    if (attempt > 1) await new Promise(resolve => setTimeout(resolve, waitMs));
    try {
      const res = await fetchFn(`${SUPABASE_URL}/rest/v1/rpc/is_username_available`, {
        method: 'POST',
        headers: { apikey: SUPABASE_KEY, 'Content-Type': 'application/json' },
        body: JSON.stringify({ p_username: 'daily-check' }),
      });
      const body = await res.text();
      if (res.ok && (body === 'true' || body === 'false')) {
        console.log('Daily check: production database answered');
        return;
      }
      problem = `HTTP ${res.status}: ${body.slice(0, 200)}`;
    } catch (e) {
      problem = String(e);
    }
    console.warn(`Daily check: attempt ${attempt} failed: ${problem}`);
  }
  throw new Error(`Daily check: production database did not answer. ${problem}`);
}

export default {
  // Reached only when no static file matches; hands back the usual 404.
  fetch(request, env) {
    return env.ASSETS.fetch(request);
  },
  async scheduled() {
    await dailyCheck();
  },
};
