export function onRequest(context) {
  const { request } = context;
  if (request.method !== "GET" && request.method !== "HEAD") return context.next();

  const url = new URL(request.url);
  const { pathname } = url;
  if (!pathname.endsWith(".html")) return context.next();

  url.pathname = pathname.endsWith("/index.html")
    ? pathname.slice(0, -"index.html".length)
    : pathname.slice(0, -".html".length);
  return context.env.ASSETS.fetch(new Request(url, request));
}
