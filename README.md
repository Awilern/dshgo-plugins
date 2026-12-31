# dshgo-plugins

DSH Go 原生插件库，目前包含：

- [local-composer-predictions](plugins/local-composer-predictions)：输入预测。空输入框预测下一句，有草稿时从末尾续写；支持候选切换、草稿变化失效、临时选择预测模型。只填入输入框，不自动发送。

## 安装

```sh
dsh plugin --profile web add /path/to/plugins/local-composer-predictions
```

安装后重启本机引擎，输入框上方会出现「输入预测」「采纳」胶囊。

## 说明

本插件适配 DSH Go 原生界面，不依赖网页版 Cordis 插件接口。预测会把近期对话文本、工具名和当前草稿发给所选模型，可能产生模型用量费用；只保留内存中的候选，不写入会话历史。

本项目的输入预测逻辑参考了 MIT 许可的 [dsh-composer-predictions](https://github.com/Stijnus/dsh-composer-predictions)，原许可证见插件目录内 `LICENSE`。
