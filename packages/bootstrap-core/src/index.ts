import config from "@libreoj/bootstrap-config/config.json";

export interface ResponseDataForRegion {
  body: string;
  contentType: string;
  cacheControl: string;
}

interface ClientInfo {
  ip: string;
  ipRegion: string;
}

const {
  responseDataForRegion,
  serviceWorker,
  buildInfo
}: {
  responseDataForRegion: Record<string, ResponseDataForRegion>;
  serviceWorker: ResponseDataForRegion;
  buildInfo: {
    buildTime: string;
    buildCommit: string;
  };
} = config;

function getResponseDataForRegion(region: string) {
  return responseDataForRegion[region] || responseDataForRegion[""];
}

export function handleRequest(request: Request, clientInfo: ClientInfo): Response {
  try {
    const baseResponseHeaders: Record<string, string> = {};
    if (request.headers.get("X-Verbose")) {
      baseResponseHeaders["X-Build-Time"] = buildInfo.buildTime;
      baseResponseHeaders["X-Build-Commit"] = buildInfo.buildCommit;
    }

    const url = new URL(request.url);

    let data: ResponseDataForRegion;
    if (url.pathname === "/sw.js") {
      data = serviceWorker;
    } else {
      data = getResponseDataForRegion(clientInfo.ipRegion);
    }

    return new Response(data.body, {
      headers: {
        ...baseResponseHeaders,
        "Content-Type": data.contentType,
        "Cache-Control": data.cacheControl,
        "Access-Control-Allow-Origin": "*",
        "Access-Control-Expose-Headers": "*"
      }
    });
  } catch {
    const requestId = crypto.randomUUID();
    const chinese = /^zh/i.test(request.headers.get("Accept-Language") || "");
    const message = chinese
      ? "页面暂时无法加载，请稍后重试。错误编号"
      : "The page could not load. Please try again later. Error ID";
    console.error(`[${requestId}] Bootstrap response failed (500)`);
    return new Response(`${message} ${requestId}`, {
      status: 500,
      headers: {
        "X-Request-Id": requestId,
        "Cache-Control": "no-store",
        "Content-Type": "text/plain; charset=utf-8"
      }
    });
  }
}
