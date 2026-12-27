# Development Notes

## Environment

- Node.js
- npm
- Zotero 9.x, 10.0.x, or 11.0.x for runtime testing

## Useful commands

```bash
npm install
npm run test:unit
npx tsc --noEmit
npm run build
```

## Verification checklist

Before publishing:

1. Confirm `package.json` version matches the release tag
2. Run `npm run build`
3. Check `.scaffold/build/zotero-reading-toolbox.xpi` exists
4. Inspect the packaged manifest:

```bash
unzip -p .scaffold/build/zotero-reading-toolbox.xpi manifest.json
```

## GitHub release notes

- Repository: `https://github.com/heimi98/zotero-random-read`
- The scaffold release URLs are configured for GitHub Releases
- Pushing a version tag (for example, `v1.0.0`) triggers the release workflow,
  which uploads the built `.xpi` and refreshes `update.json` on the `release` tag
- If the Release already exists, the workflow uploads assets to it. To retry an
  existing tag, run the Release workflow manually with that tag as its input.
