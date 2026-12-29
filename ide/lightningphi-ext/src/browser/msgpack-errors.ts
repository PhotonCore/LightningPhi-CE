import { MsgPackExtensionManager } from '@theia/core/lib/common/message-rpc/msg-pack-extension-manager';
import { registerMsgPackExtensions } from '@theia/core/lib/common/message-rpc/rpc-message-encoder';

/**
 * 后端回给前端的错误（RPC 报错）用 msgpack 扩展类型 1 编码。打包后前端没有执行 Theia 注册它的那行副作用导入时，
 * 一收到错误响应就抛 "Unknown extension 1"，该条消息丢失。装机版关掉的服务每个请求都回错误，所以这里确保已注册。
 */
if (!MsgPackExtensionManager.getInstance().getExtension(1)) {
    registerMsgPackExtensions();
}
