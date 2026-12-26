# Language engine

**English** | [简体中文](language-engine.zh-Hans.md)

The currently selected language engine is [dryas-labs/OpenSysML](https://github.com/dryas-labs/OpenSysML).

Systrace gives each saved-project analysis process a default Go runtime memory
target of 1 GiB. This soft target can reduce peak use during validation at the
cost of additional garbage collection. Large models can exceed it. To choose
a different target, set `GOMEMLIMIT` in the environment that starts the editor.
An existing value, including `off`, takes precedence. Systrace leaves the
editor language server and standalone command-line environment unchanged.
