# Remove: usage meter

Every step is safe to re-run. The file already written stays; delete `<exports path>/usage-meter`
by hand if you want it gone.

## 1. Remove the status line

In the owner's Claude Code settings (`~/.claude/settings.json`, or the source it is generated
from), put back the `statusLine` command that the one running `dist/usage-meter/main.js` replaced,
or delete the entry if there was none.

## 2. Remove the hourly task

On the Windows machine, as the owner:

```bat
schtasks /Delete /TN "NanoClaw usage meter" /F
rmdir /s /q %USERPROFILE%\usage-meter
```

## 3. Remove the mounts

For each agent given a row for the folder:

```bash
ncl groups config remove-mount --id <group-id> --host <exports path>/usage-meter --container usage-meter
ncl groups restart --id <group-id>
```

## 4. Remove the copied files and rebuild

```bash
rm -rf src/usage-meter dist/usage-meter
pnpm run build
```
