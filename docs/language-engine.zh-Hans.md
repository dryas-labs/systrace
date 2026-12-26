# Language engine

[English](language-engine.md) | **简体中文**

当前选用的 language engine 是 [dryas-labs/OpenSysML](https://github.com/dryas-labs/OpenSysML)。

Systrace 为每个已保存项目的分析进程设置默认值为 1 GiB 的 Go 运行时软内存目标。
这个目标通过更频繁的垃圾回收降低校验期间的内存峰值。模型较大时，实际占用可能超过目标。
如需调整，请在启动编辑器的环境中设置 `GOMEMLIMIT`。已有配置（包括 `off`）优先。
编辑器语言服务器和独立命令行的运行环境保持不变。
