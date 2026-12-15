import {defineConfig, Plugin, UserConfigExport} from "vite";
import react from "@vitejs/plugin-react";
//@ts-ignore
import fs from "fs";
//@ts-ignore
import path from "path";
import conf from "./site.config.json" with {type: "json"};

const VIRTUAL_PROCESS_ICONS_ID = "virtual:terminal-process-icons";
const RESOLVED_VIRTUAL_PROCESS_ICONS_ID = "\0" + VIRTUAL_PROCESS_ICONS_ID;

function terminalProcessIconsPlugin(): Plugin {
    const mapPath = path.resolve(import.meta.dirname, "./app/Terminal/processIcons.json");
    const iconsDir = path.resolve(import.meta.dirname, "./node_modules/simple-icons/icons");

    return {
        name: "terminal-process-icons",
        resolveId(id) {
            if (id === VIRTUAL_PROCESS_ICONS_ID) {
                return RESOLVED_VIRTUAL_PROCESS_ICONS_ID;
            }
            return null;
        },
        load(id) {
            if (id !== RESOLVED_VIRTUAL_PROCESS_ICONS_ID) return null;
            this.addWatchFile(mapPath);
            const raw = JSON.parse(fs.readFileSync(mapPath, "utf8")) as {
                slugs: string[];
                aliases: Record<string, string[]>;
            };
            const uniqueSlugs = [...new Set([...raw.slugs, ...Object.keys(raw.aliases)])];
            const paths: Record<string, string> = {};
            for (const slug of uniqueSlugs) {
                const svgPath = path.join(iconsDir, `${slug}.svg`);
                if (!fs.existsSync(svgPath)) continue;
                const svg = fs.readFileSync(svgPath, "utf8");
                const match = svg.match(/<path\s+d="([^"]+)"/);
                if (match) {
                    paths[slug] = match[1];
                }
            }
            return {
                code: `export const processIconPaths = ${JSON.stringify(paths)};`,
                map: {mappings: ""},
            };
        },
        handleHotUpdate(ctx) {
            if (ctx.file === mapPath) {
                const mod = ctx.server.moduleGraph.getModuleById(RESOLVED_VIRTUAL_PROCESS_ICONS_ID);
                if (mod) {
                    ctx.server.moduleGraph.invalidateModule(mod);
                    return [mod];
                }
            }
            return undefined;
        },
    };
}

// https://vitejs.dev/config/

type Mode = "development" | "local-dev" | "production" | "compose" | string;

function targetFromConfig(mode: Mode): string {
    if (mode.startsWith("http")) {
        return mode;
    }

    switch (mode) {
        case "development":
            return `https://${conf.DEV_SITE}`;
        case "sandbox":
            return `https://${conf.SANDBOX_SITE}`;
        case "prod": // development mode against production backend
            return `https://${conf.PRODUCTION_SITE}`;
        case "compose":
            return "http://backend:8080";
        case "local-dev":
        case "production":
        default:
            return "http://localhost:8080";
    }
}

export default ({mode, port, ...rest}: { mode: Mode; port?: number; }): UserConfigExport => {
    const sharedProxySetting = {
        target: targetFromConfig(mode),
        ws: true,
        changeOrigin: true,
        rewriteWsOrigin: mode !== "compose",
        headers: {
            "Access-Control-Allow-Origin": "*",
            "Access-Control-Allow-Methods": "GET, POST, PUT, DELETE, PATCH, OPTIONS",
            "Access-Control-Allow-Headers": "X-Requested-With, content-type, Authorization",
            "Cross-Origin-Opener-Policy": "same-origin",
            "Cross-Origin-Embedder-Policy": "require-corp",
        }
    };

    const proxy = {
        "/auth/": sharedProxySetting,
        "/api/": sharedProxySetting,
        "/ucloud/development/": {
            // NOTE(Dan): This always attempts to go to the integration module
            target: "http://integration-module:8889",
            ws: true,
            changeOrigin: true,

            headers: {
                "Access-Control-Allow-Origin": "*",
                "Access-Control-Allow-Methods": "GET, POST, PUT, DELETE, PATCH, OPTIONS",
                "Access-Control-Allow-Headers": "X-Requested-With, content-type, Authorization"
            }
        },
        "/ucloud/": sharedProxySetting,
    };

    return defineConfig({
        clearScreen: false,
        build: {
            assetsInlineLimit: 0
        },
        define: {
            /*
                Note(Jonas): Added because of React-Markdown using the `assert` function,
                which is why the assert package is installed.

                Note(Jonas, 30/6/2025): Is this still an issue?
            */
            "process.env": {},
            DEVELOPMENT_ENV: mode !== "production",
        },
        mode: mode === "production" ? "production" : "development",
        plugins: [react(), terminalProcessIconsPlugin()],
        resolve: {
            alias: {
                //@ts-ignore
                "@": path.resolve(import.meta.dirname, "./app"),
                "monaco-editor/esm/vs": "monaco-editor",
                "./dompurify/dompurify.js": path.resolve(import.meta.dirname, "./node_modules/dompurify/dist/purify.es.mjs")
            }
        },
        preview: {
            allowedHosts: ["ucloud.localhost.direct", "localhost:9000", "frontend:9000"],
            port: 9000,
            host: "0.0.0.0",
            proxy,
        },
        server: {
            allowedHosts: ["ucloud.localhost.direct", "localhost:9000"],
            port: port ?? 9000,
            host: "0.0.0.0",
            cors: {
                origin: "*",
                methods: ["GET", "HEAD", "PUT", "PATCH", "POST", "DELETE"],
                allowedHeaders: ["X-Requested-With", "content-type", "Authorization"]
            },
            // Use regex instead? These all match.
            proxy,
            watch: {
                usePolling: true,
                interval: 1000,
                binaryInterval: 3000,
                alwaysStat: true,
                depth: 99,
            }
        },
        worker: {}
    });
};
