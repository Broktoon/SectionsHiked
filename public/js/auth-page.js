// Sign in, sign up, password reset and the username prompt (auth.html).
// Requires auth.js.
(function () {
  let redirecting = false;

  // --- CAPTCHA (Cloudflare Turnstile) ---
  // One widget per email form, drawn when its panel is first shown. The key is
  // public; its secret half is in each Supabase project's settings. If Turnstile
  // can't load or run, the form is still sent, and Supabase decides.
  const TURNSTILE_KEY = '0x4AAAAAAHLsLQ0kloo7WWoE';
  const captchas = {};   // panel id -> { id, token, failed, wake }
  const captchaLoaded = new Promise(resolve => {
    const s = document.createElement('script');
    s.src = 'https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit';
    s.onload = () => resolve(!!window.turnstile);
    s.onerror = () => resolve(false);
    document.head.appendChild(s);
  });

  async function drawCaptcha(panelId) {
    const box = document.querySelector('#' + panelId + ' .captcha');
    if (!box || captchas[panelId] || !(await captchaLoaded) || captchas[panelId]) return;
    const c = captchas[panelId] = { token: null, failed: false, wake: () => {} };
    c.id = turnstile.render(box, {
      sitekey: TURNSTILE_KEY,
      size: 'flexible',
      callback: token => { c.token = token; c.failed = false; c.wake(); },
      'expired-callback': () => { c.token = null; },
      'error-callback': code => {
        console.warn('Turnstile error', code);
        c.failed = true;
        c.wake();
        return true;
      },
    });
  }

  // A token for one request. Each works once, so a fresh one is started for
  // the next attempt. Undefined if Turnstile isn't working.
  async function takeCaptcha(panelId) {
    if (!(await captchaLoaded)) return undefined;
    await drawCaptcha(panelId);
    const c = captchas[panelId];
    if (!c.token && !c.failed) {
      await new Promise(resolve => { c.wake = resolve; setTimeout(resolve, 10000); });
    }
    if (c.failed) return undefined;
    if (!c.token) throw new Error('Please complete the security check, then try again.');
    const token = c.token;
    c.token = null;
    turnstile.reset(c.id);
    return token;
  }

  // Arriving from a password-reset email also signs the user in, so this page
  // must ask for the new password instead of sending them on to the app.
  const recovering = AUTH_RETURN.type === 'recovery' && !AUTH_RETURN.error;

  // Respect ?mode=signup link from the landing page
  const mode = new URLSearchParams(window.location.search).get('mode');
  if (mode === 'signup') switchTab('signup');
  else if (!recovering) drawCaptcha('signin-panel');

  if (AUTH_RETURN.error) {
    switchTab('signin');
    showError('signin-error', AUTH_RETURN.errorCode === 'otp_expired'
      ? 'That link has expired or was already used. If you were confirming your account, try signing in. To reset your password, request a new link below.'
      : AUTH_RETURN.error);
  }

  // Check for an existing session (also triggers the token exchange after an
  // OAuth redirect or an emailed link)
  sb.auth.getSession().then(({ data: { session } }) => {
    if (recovering) {
      if (session) { showPanel('reset-panel'); return; }
      showError('signin-error', 'That password link didn’t work. Please request a new one below.');
      return;
    }
    if (session && !redirecting) handleSessionRedirect(session.user);
  });

  // onAuthStateChange fires once the OAuth code exchange completes
  sb.auth.onAuthStateChange((event, session) => {
    if (event === 'SIGNED_IN' && session && !redirecting && !recovering) {
      handleSessionRedirect(session.user);
    }
  });

  async function handleSessionRedirect(user) {
    redirecting = true;
    try {
      const { data: profile } = await sb.from('profiles')
        .select('username')
        .eq('id', user.id)
        .single();
      if (profile?.username) {
        window.location.href = '/app.html';
      } else {
        showPanel('username-panel');
      }
    } catch {
      // Profile row missing or network error — show username prompt to recover
      showPanel('username-panel');
    }
  }

  // --- UI helpers ---

  function showPanel(id) {
    document.querySelectorAll('.auth-panel').forEach(p => p.classList.add('hidden'));
    document.getElementById(id).classList.remove('hidden');
    const isTabPanel = id === 'signin-panel' || id === 'signup-panel';
    document.getElementById('auth-tabs').classList.toggle('hidden', !isTabPanel);
    drawCaptcha(id);
  }

  function switchTab(tab) {
    document.querySelectorAll('.tab-btn').forEach(b =>
      b.classList.toggle('active', b.dataset.tab === tab)
    );
    showPanel(tab + '-panel');
  }

  function showError(id, msg) {
    const el = document.getElementById(id);
    el.textContent = msg;
    el.classList.remove('hidden');
  }

  function clearError(id) {
    document.getElementById(id).classList.add('hidden');
  }

  function setLoading(btn, loading) {
    btn.disabled = loading;
    btn.textContent = loading ? 'Please wait…' : btn.dataset.label;
  }

  function friendlyError(msg) {
    if (msg.includes('Invalid login credentials'))  return 'Incorrect email or password.';
    if (msg.includes('Email not confirmed'))         return 'Please confirm your email before signing in.';
    if (msg.includes('User already registered'))    return 'An account with this email already exists.';
    if (msg.includes('Password should be'))         return 'Password must be at least 8 characters.';
    if (msg.includes('should be different'))        return 'Please choose a password you haven’t used here before.';
    if (/captcha/i.test(msg))
      return 'The security check didn’t work. Reload the page and try again, and turn off any ad or script blocker for this site.';
    if (msg.includes('rate limit') || msg.includes('For security purposes'))
      return 'Too many requests. Please wait a few minutes and try again.';
    return msg;
  }

  function validateUsername(username) {
    if (!/^[a-zA-Z0-9_-]{3,30}$/.test(username)) {
      return 'Username must be 3–30 characters: letters, numbers, _ and - only.';
    }
    return null;
  }

  function validatePassword(password, confirm) {
    if (password !== confirm) return 'Passwords do not match.';
    if (password.length < 8)  return 'Password must be at least 8 characters.';
    return null;
  }

  // --- Tab switching ---
  document.querySelectorAll('.tab-btn').forEach(btn =>
    btn.addEventListener('click', () => switchTab(btn.dataset.tab))
  );

  // --- Sign In form ---
  document.getElementById('signin-form').addEventListener('submit', async e => {
    e.preventDefault();
    const btn = e.target.querySelector('[type=submit]');
    clearError('signin-error');
    setLoading(btn, true);
    try {
      const result = await signIn(
        document.getElementById('signin-email').value,
        document.getElementById('signin-password').value,
        await takeCaptcha('signin-panel')
      );
      await handleSessionRedirect(result.user);
    } catch (err) {
      showError('signin-error', friendlyError(err.message));
      setLoading(btn, false);
    }
  });

  // --- Sign Up form ---
  document.getElementById('signup-form').addEventListener('submit', async e => {
    e.preventDefault();
    const btn = e.target.querySelector('[type=submit]');
    clearError('signup-error');

    const username = document.getElementById('signup-username').value.trim();
    const email    = document.getElementById('signup-email').value;
    const password = document.getElementById('signup-password').value;
    const confirm  = document.getElementById('signup-confirm').value;

    const problem = validateUsername(username) || validatePassword(password, confirm);
    if (problem) { showError('signup-error', problem); return; }

    setLoading(btn, true);
    try {
      await signUp(email, password, username, await takeCaptcha('signup-panel'));
      document.getElementById('verify-email').textContent = email;
      showPanel('verify-panel');
    } catch (err) {
      showError('signup-error', friendlyError(err.message));
      setLoading(btn, false);
    }
  });

  // --- Forgot password: ask for a link ---
  document.getElementById('forgot-btn').addEventListener('click', () => {
    document.getElementById('forgot-email').value = document.getElementById('signin-email').value;
    showPanel('forgot-panel');
    document.getElementById('forgot-email').focus();
  });
  document.getElementById('forgot-form').addEventListener('submit', async e => {
    e.preventDefault();
    const btn = e.target.querySelector('[type=submit]');
    clearError('forgot-error');
    const email = document.getElementById('forgot-email').value.trim();
    if (!email) { showError('forgot-error', 'Please enter your email.'); return; }
    setLoading(btn, true);
    try {
      await requestPasswordReset(email, await takeCaptcha('forgot-panel'));
      document.getElementById('forgot-sent-email').textContent = email;
      showPanel('forgot-sent-panel');
    } catch (err) {
      showError('forgot-error', friendlyError(err.message));
    }
    setLoading(btn, false);
  });

  // --- Forgot password: choose the new one ---
  document.getElementById('reset-form').addEventListener('submit', async e => {
    e.preventDefault();
    const btn = e.target.querySelector('[type=submit]');
    clearError('reset-error');
    const password = document.getElementById('reset-password').value;
    const problem = validatePassword(password, document.getElementById('reset-confirm').value);
    if (problem) { showError('reset-error', problem); return; }
    setLoading(btn, true);
    try {
      const user = await setNewPassword(password);
      await handleSessionRedirect(user);
    } catch (err) {
      showError('reset-error', friendlyError(err.message));
      setLoading(btn, false);
    }
  });

  // --- Google OAuth (both buttons use the same handler) ---
  async function handleGoogle() {
    try {
      await signInWithGoogle();
      // Browser navigates to Google — nothing more to do here
    } catch (err) {
      console.error('Google OAuth error:', err.message);
    }
  }
  document.getElementById('google-signin').addEventListener('click', handleGoogle);
  document.getElementById('google-signup').addEventListener('click', handleGoogle);

  // --- Username prompt (post-OAuth) ---
  document.getElementById('username-form').addEventListener('submit', async e => {
    e.preventDefault();
    const btn = e.target.querySelector('[type=submit]');
    clearError('username-error');

    const username = document.getElementById('chosen-username').value.trim();
    const usernameErr = validateUsername(username);
    if (usernameErr) { showError('username-error', usernameErr); return; }

    setLoading(btn, true);
    try {
      const { data: { user } } = await sb.auth.getUser();
      await setUsername(user.id, username);
      window.location.href = '/app.html';
    } catch (err) {
      showError('username-error', friendlyError(err.message));
      setLoading(btn, false);
    }
  });

  // --- Back to sign in (from the message panels) ---
  document.querySelectorAll('.back-to-signin').forEach(btn =>
    btn.addEventListener('click', () => switchTab('signin'))
  );
}());
