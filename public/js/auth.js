// Supabase client — initialized once, referenced by all scripts.
// Load this script before db.js, map.js, or app.js on every page.
//
// The web address decides the database. Only the real site uses production;
// everywhere else (workers.dev, branch previews, localhost) uses test, so
// trying something out can never touch users' data. These keys are public by
// design: row level security is what protects the data.
const SUPABASE_PROJECTS = {
  production: {
    url: 'https://bmgkdgrhqjclgbqhhfaz.supabase.co',
    key: 'sb_publishable_bkuKkyfCXK5YPhLjyEIkYg_JoN14xau',
  },
  test: {
    url: 'https://cfezwxpsiorvizzlxkih.supabase.co',
    key: 'sb_publishable_Tw_7FLr4f2eULLY4xOPvyg_rkV2XPN2',
  },
}
const PRODUCTION_HOSTS = ['sectionshiked.com', 'www.sectionshiked.com']
const SUPABASE_ENV = PRODUCTION_HOSTS.includes(window.location.hostname) ? 'production' : 'test'
const { url: SUPABASE_URL, key: SUPABASE_KEY } = SUPABASE_PROJECTS[SUPABASE_ENV]

// What an emailed link or OAuth redirect came back with. Read before the
// client is created, because the client clears it from the address.
const AUTH_RETURN = (() => {
  const hash = new URLSearchParams(window.location.hash.slice(1))
  const query = new URLSearchParams(window.location.search)
  const get = k => hash.get(k) ?? query.get(k)
  return { type: get('type'), error: get('error_description'), errorCode: get('error_code') }
})()

// window.supabase is the library from the CDN; sb is our client instance.
const sb = window.supabase.createClient(SUPABASE_URL, SUPABASE_KEY)
window.sb = sb

// The email calls below take a captchaToken (see auth-page.js). Supabase checks
// it when CAPTCHA protection is on for the project, and ignores it when it isn't.

// Sign in with email + password.
async function signIn(email, password, captchaToken) {
  const { data, error } = await sb.auth.signInWithPassword({ email, password, options: { captchaToken } })
  if (error) throw error
  return data
}

// Sign up with email + password + username.
// Checks availability first, then passes username in user metadata so the
// on_auth_user_created trigger can write it directly to profiles.
async function signUp(email, password, username, captchaToken) {
  const available = await isUsernameAvailable(username)
  if (!available) throw new Error('Username is already taken.')
  const { data, error } = await sb.auth.signUp({
    email,
    password,
    options: { data: { username }, emailRedirectTo: window.location.origin + '/auth.html', captchaToken }
  })
  if (error) throw error
  return data
}

// Email a link for choosing a new password. Succeeds whether or not the
// address has an account, so it can't be used to find out who has one.
async function requestPasswordReset(email, captchaToken) {
  const { error } = await sb.auth.resetPasswordForEmail(email, {
    redirectTo: window.location.origin + '/auth.html',
    captchaToken
  })
  if (error) throw error
}

// Set a new password for the signed-in user. Returns the user.
async function setNewPassword(password) {
  const { data, error } = await sb.auth.updateUser({ password })
  if (error) throw error
  return data.user
}

// Permanently delete the signed-in user and everything they logged.
async function deleteAccount() {
  const { error } = await sb.rpc('delete_my_account')
  if (error) throw error
  // The account is gone, so only this browser's copy of the session is left.
  await sb.auth.signOut({ scope: 'local' })
  window.location.href = '/'
}

// Redirect to Google for OAuth sign-in.
// After Google auth, Supabase redirects back to /auth.html with a code param.
async function signInWithGoogle() {
  const { error } = await sb.auth.signInWithOAuth({
    provider: 'google',
    options: { redirectTo: window.location.origin + '/auth.html' }
  })
  if (error) throw error
}

// Sign out and return to the landing page.
async function signOut() {
  const { error } = await sb.auth.signOut()
  if (error) throw error
  window.location.href = '/'
}

// Set or update username for a user (used by the post-OAuth username prompt).
async function setUsername(userId, username) {
  const available = await isUsernameAvailable(username)
  if (!available) throw new Error('Username is already taken.')
  const { error } = await sb.from('profiles').update({ username }).eq('id', userId)
  if (error) throw error
}

// Returns true if the username is not yet claimed (calls an RPC callable by anon).
async function isUsernameAvailable(username) {
  const { data, error } = await sb.rpc('is_username_available', { p_username: username })
  if (error) throw error
  return data
}

// Returns the current user's profile row, or null if not signed in.
async function getProfile() {
  const { data: { user } } = await sb.auth.getUser()
  if (!user) return null
  const { data, error } = await sb.from('profiles').select('*').eq('id', user.id).single()
  if (error) throw error
  return data
}
