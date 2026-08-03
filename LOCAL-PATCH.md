# Local OpenChamber patch

Base: OpenChamber `v1.17.2`

Purpose: archive every server-reported descendant when a parent session is archived. The released sidebar only archives descendants currently loaded in client state.

The launcher uses `PATCH_ACTIVE` as its gate and serves `packages/web` directly. Rebuild after source changes:

```powershell
bun run build:web
```

Remove this patch after an upstream OpenChamber release contains the equivalent fix:

1. Delete `PATCH_ACTIVE`.
2. Remove the `OPENCHAMBER_PATCH_*` launcher block and update-skip gate.
3. Remove `OPENCHAMBER_PATCH_ROOT` from `Patch OpenChamber SimpleGit.ps1`.
