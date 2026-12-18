import os
import subprocess
import sys
import time

# A runner can lose foreground activation between tray startup and
# the first window. Each retry must pass the entire signed-app test.
command = [sys.executable, "scripts/smoke-macos-sparkle.py", sys.argv[1]]
failure = ("ONEYES_DOCK_REOPEN_FAILED Main window did not settle: "
           "expected restored=true minimized=false; "
           "actual visible=true minimized=false focused=false")
import tempfile
temp = os.environ["RUNNER_TEMP"]
helper = os.path.join(temp, "first-window")
subprocess.run(["/usr/bin/xcrun", "swiftc", os.path.join(os.path.dirname(os.path.abspath(__file__)), "FirstWindow.swift"),
                "-o", helper], check=True, timeout=120)
for attempt in range(1, 4):
    # A previous crash must not leave an in-progress updater session
    # or a localhost feed pointing at a fixture which no longer exists.
    with tempfile.TemporaryDirectory(dir=temp, prefix="oneyes-prefs-") as prefs:
        env = dict(os.environ, CFFIXED_USER_HOME=prefs)
        observer = subprocess.Popen([helper, os.path.realpath(sys.argv[1])])
        try:
            check = subprocess.run(command, env=env, stdout=subprocess.PIPE,
                                   stderr=subprocess.STDOUT, text=True,
                                   errors="replace", timeout=150)
        finally:
            if observer.poll() is None:
                observer.terminate()
            observer.wait(timeout=5)
    print(check.stdout, end="", flush=True)
    if check.returncode == 0:
        break
    lines = [line.strip() for line in check.stdout.splitlines()]
    first_focus = (
        check.returncode == 1
        and "ONEYES_AUTOSTART_TRAY_READY" in lines
        and lines.count(failure) == 1
        and lines.index("ONEYES_AUTOSTART_TRAY_READY") < lines.index(failure)
        and "Packaged macOS app exited early: 1" in lines
        and not any(line.startswith(("ONEYES_LOGIN_INTERACTIVE", "ONEYES_DOCK_REOPEN_CASE",
                                     "ONEYES_SPARKLE_SMOKE_ERROR", "ONEYES_CLIPBOARD_FAILED",
                                     "Traceback (most recent call last):")) for line in lines)
    )
    if not first_focus or attempt == 3:
        sys.exit(check.returncode or 1)
    print(f"::warning::Initial macOS window did not gain focus. Repeating full smoke test ({attempt + 1}/3).", flush=True)
    time.sleep(2 * attempt)
