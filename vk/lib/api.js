"use strict";

const VK_API = "https://api.vk.com/method/";
const VK_VERSION = "5.199";

function createVkApi(token, logRaw) {
    return async function vkApi(method, params, signal) {
        // undefined-параметры не передаём вовсе: URLSearchParams превратил бы их
        // в строки «undefined» (ВК показывает их как текст сообщения); вложенные
        // объекты (клавиатуры) — строкуем
        const clean = {};
        for (const [k, v] of Object.entries(params)) {
            if (v === undefined) continue;
            clean[k] = v && typeof v === "object" && !Buffer.isBuffer(v) ? JSON.stringify(v) : v;
        }
        const qs = new URLSearchParams(Object.assign({ access_token: token, v: VK_VERSION }, clean));
        if (logRaw) {
            const logged = new URLSearchParams(qs);
            logged.set('access_token', '…');
            for (const key of ['message', 'attachment', 'format_data']) {
                const value = logged.get(key);
                if (value) logged.set(key, value.replace(/https:\/\/vk\.(?:me|com|ru)\/join\/[^\s"<>]+/gi, '[invite link]'));
            }
            console.log('>> ' + method, logged.toString());
        }
        // POST с form-body — как в vksdk/pinguin: клавиатуры в query string
        // (GET) ВК портит («unknown fields» на каждой кнопке)
        const timeout = AbortSignal.timeout(30000);
        const res = await fetch(VK_API + method, {
            method: "POST",
            headers: { "Content-Type": "application/x-www-form-urlencoded" },
            body: qs,
            signal: signal ? AbortSignal.any([signal, timeout]) : timeout
        });
        if (!res.ok) throw Object.assign(new Error(method + " HTTP " + res.status), { httpStatus: res.status });
        const body = await res.json();
        if (logRaw && method !== 'messages.getInviteLink') console.log("<< " + method,
            JSON.stringify(body).replace(/https:\/\/vk\.(?:me|com|ru)\/join\/[^\s"<>\\]+/gi, '[invite link]').slice(0, 800));
        if (body.error) throw Object.assign(new Error(method + " " + body.error.error_code + ": " + body.error.error_msg),
            { vkCode: body.error.error_code });
        return body.response;
    };
}
module.exports = { createVkApi };
