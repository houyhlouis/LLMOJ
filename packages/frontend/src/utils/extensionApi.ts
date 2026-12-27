import { appState } from "@/appState";
import { RouteError } from "@/AppRouter";
import { needsReauthentication } from "@/utils/reauthentication";
import { describeFailure, RequestOptions, send } from "@/utils/transport";

/**
 * Calls a route that has no generated client, and throws a `RouteError` with a finished message when it fails. Without
 * a `body` it's a GET request. Aborting `signal` rejects with an `AbortError`.
 */
export async function extensionApi<T = any>(path: string, body?: unknown, options: RequestOptions = {}): Promise<T> {
  const reply = await send({ path, method: body === undefined ? "get" : "post", body, ...options });
  if (reply.lost === "cancelled") throw new DOMException("Request cancelled.", "AbortError");
  // The browser's own message is technical and always in its own language
  if (reply.lost || reply.unconfirmed)
    throw new RouteError(describeFailure(reply), { showRefresh: true, showBack: true });

  const { status, data } = reply;
  if ([200, 201].includes(status) && !data?.error) return data;
  const zh = appState.locale === "zh_CN";
  const messages = {
    400: zh ? "输入不合法，请检查内容。" : "Invalid input. Check the form.",
    401: zh ? "请先登录。" : "Please sign in.",
    403: needsReauthentication(data)
      ? zh
        ? "请先确认密码再进行此更改。"
        : "Confirm your password to make this change."
      : zh
        ? "没有执行此操作的权限。"
        : "Permission denied.",
    404: zh ? "内容不存在或无权访问。" : "Not found or unavailable.",
    409: zh ? "内容已更新，请刷新后重试。" : "Content changed. Reload and try again."
  };
  const message =
    data?.error === "OPERATION_OWNER_CHANGED"
      ? zh
        ? "此浏览器现已登录另一个账号，请刷新页面后再试。"
        : "This browser is now signed in to another account. Reload the page and try again."
      : describeFailure(reply) || messages[status] || (zh ? "请求失败，请重试。" : "Request failed. Please try again.");
  throw new RouteError(message);
}
