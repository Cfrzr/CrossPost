// Opened from the home screen while signed out: go straight to signing in.
if (location.pathname === '/' && (matchMedia('(display-mode: standalone)').matches || navigator.standalone)) location.replace('/login.html');
