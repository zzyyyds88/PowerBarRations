# 脱敏模型的显式构建目录（占位）

本目录是 `Dockerfile` 里 `pii-model` 阶段的默认 COPY 源，只用于保证**干净 clone 可构建**：
默认（`PBR_EMBED_PII_MODEL=0`）镜像不内置模型，本目录除说明文件外不参与产物（构建期被清空）。

模型文件（约 37 MB，三个文件，属部署私有数据）**不入库**，文件名与 `internal/privacy/pii`
的 `modelFiles` 一致：

- `model_int8.onnx`
- `model_int8.onnx_data`
- `tokenizer.json`

放置方式二选一：

1. 直接把三个文件放进本目录（已被本目录的 `.gitignore` 排除），然后
   `PBR_EMBED_PII_MODEL=1 ./deploy/release.sh --build-only`；
2. 用 `PBR_PII_MODEL_SRC_DIR` 指向仓库内其他目录（例如控制台下载后的
   `privacy/astrlink-guard/7216b6a3b897/`），`deploy/release.sh` 会校验后通过
   `--build-arg PBR_PII_MODEL_SRC=<相对路径>` 传给构建。

不内置模型时，运行时由 `PBR_PII_MODEL_DIR` 指向数据卷/预置目录，或留空让控制台按需下载到
`<SQLITE_PATH 所在目录>/privacy/astrlink-guard/<revision>/`（design-v1 §16.11、privacy-spec §3.2）。