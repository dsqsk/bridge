#!/bin/zsh -l
# 在 Finder 里双击即可打开 Bridge 界面。
cd "${0:A:h}" && exec node --experimental-strip-types --disable-warning=ExperimentalWarning src/ui-cli.ts
