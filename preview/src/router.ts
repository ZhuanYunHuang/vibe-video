// 前端页面路由表：
// 新增页面时先在 ROUTES 里登记，再在 App.tsx 里补对应 page 的渲染分支。
// 所有跳转统一调用 pushRoute，避免 URL 与路由表脱节。

export type PageKey = "home" | "separate" | "gif";

export type RouteInfo = {
    path: string;
    page: PageKey;
    label: string;
    view: string;
    description: string;
};

export const ROUTES: RouteInfo[] = [
    {
        path: "/",
        page: "home",
        label: "实时预览",
        view: "App（首页）",
        description: "首页：业务视频 / 特效 Demo 列表，播放器通过 ?v=<videoId>&debug=1&f=<frame> 定位",
    },
    {
        path: "/separate",
        page: "separate",
        label: "歌曲分离",
        view: "SeparatePage",
        description: "上传歌曲，测量 BPM、按目标 BPM 变速，分离人声 / 伴奏 / 乐器",
    },
    {
        path: "/gif",
        page: "gif",
        label: "图片动图",
        view: "GifPage",
        description: "上传图片，生成呼吸循环 GIF，含历史生成记录",
    },
];

export type Route = {
    page: PageKey;
    videoId: string | null;
    debug: boolean;
    frame?: number;
};

export const routePath = (page: PageKey) => ROUTES.find((route) => route.page === page)?.path ?? "/";

// 从当前 URL 解析路由；未知路径回落到首页
export const readRoute = (): Route => {
    const search = new URLSearchParams(window.location.search);
    const frame = Number(search.get("f"));
    const matched = ROUTES.find((route) => route.path === window.location.pathname);
    return {
        page: matched?.page ?? "home",
        videoId: search.get("v"),
        debug: search.get("debug") === "1",
        frame: search.get("f") !== null && Number.isFinite(frame) ? frame : undefined,
    };
};

// 页面跳转统一入口：search 用于首页播放器的 query 参数
export const pushRoute = (page: PageKey, search?: string) => {
    const path = routePath(page);
    window.history.pushState(null, "", search ? `${path}?${search}` : path);
};
