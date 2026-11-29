# 宿主与后台操作

```sh
nous runtime run
```

宿主持有选定实例。另一终端仍可用普通命令写入、读取、编辑或检查运行状态。本机命令按同一实例选择定位宿主，在 Windows 使用当前用户作用域的 DPAPI 凭据，在 POSIX 使用所有者私有文件。宿主和本机命令之间走本地回环。源文件由客户端打开，字节经材料入口交付。

可以在保存时请求后台标注或刷新。以下命令在宿主启动后执行。

```sh
nous journal create --file ./notes.md --annotate --refresh --background
nous runtime operations list
nous runtime operations read "<操作 ID>"
nous runtime operations wait "<操作 ID>"
nous runtime operations cancel "<操作 ID>"
```

运行列表包括宿主正在执行的根操作以及最近的终态。等待受本次命令的期限控制。显式取消传到真正持有工作的操作，待清理结束后返回。后台维护的具体结果由 `cognition.maintenanceStatus` 读取，使用保存结果中返回的同一操作 ID。宿主重启后，已保存的原件、修订、草稿、成果和证据按正式引用继续读取。

`--inline` 在当前调用内等待维护，也是普通写入的缺省方式。正文提交后如果维护失败，返回正文引用和具体问题。

## SDK 宿主

```ts
import { openNousInstallation, serveNous } from "nous";

const controller = new AbortController();
process.once("SIGINT", () => controller.abort());
const session = await openNousInstallation("./data").instance("default").open();
try {
  await serveNous(session, { signal: controller.signal });
} finally {
  await session.close();
}
```

组件宿主可以在同一 SDK 会话启用 `session.api.cognitiveMaintenance.enableBackground()`，再用会话的 `api.execution.operations` 查看和控制真实操作。由宿主显式配置 HTTP、MCP 或 gRPC 的用法见[实例与宿主](instance-selection.md)。
