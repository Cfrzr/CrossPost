// Opened from the home screen while signed out: go straight to signing in.
if (matchMedia('(display-mode: standalone)').matches || navigator.standalone) location.replace('/login.html');
