// Starts app.html once the session check passes. Loaded last.
(async function () {
  const { data: { session } } = await sb.auth.getSession();
  if (!session) { window.location.href = '/auth.html'; return; }

  const { data: profile } = await sb.from('profiles')
    .select('username')
    .eq('id', session.user.id)
    .single();
  if (!profile?.username) { window.location.href = '/auth.html'; return; }

  document.getElementById('username-label').textContent = profile.username;
  document.getElementById('app-loading').classList.add('hidden');
  document.getElementById('app-shell').classList.remove('hidden');

  await initApp(session.user);
}());

document.getElementById('signout-btn').addEventListener('click', signOut);
