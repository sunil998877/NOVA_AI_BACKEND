import { env } from "../../config/env.js";
import { getRedis } from "../../config/redis.js";
import { CACHE_KEYS, RESEARCH_CACHE_SCHEMA } from "./queue.constants.js";

const metrics = {
    hits: 0,
    misses: 0,
    writes: 0,
    errors: 0,
};

function ttlSeconds() {
    const hours = Number(env.researchCacheTtlHours || 6);
    return Math.max(60, Math.round(hours * 3600));
}

export function getCacheMetrics() {
    const total = metrics.hits + metrics.misses;
    return {
        ...metrics,
        hitRate: total ? Number((metrics.hits / total).toFixed(4)) : 0,
    };
}

const LEGAL_SUFFIX_RE = /\b(inc|incorporated|llc|ltd|limited|pvt|private|corp|corporation|co|company|gmbh|plc|llp)\b/g;

function usableRedis() {
    const redis = getRedis();
    if (!redis || redis.status === "end" || redis.status === "close") return null;
    return redis;
}

export function normalizeCompanyCacheSlug(companyName = "") {
    const cleaned = String(companyName || "")
        .toLowerCase()
        .replace(LEGAL_SUFFIX_RE, " ")
        .replace(/[^a-z0-9]+/g, "");
    if (!cleaned || cleaned === "unknownorganization" || cleaned.length < 2) return "";
    return cleaned;
}

export async function cacheGet(key) {
    const redis = usableRedis();
    if (!redis) {
        metrics.misses += 1;
        return null;
    }
    try {
        const raw = await redis.get(key);
        if (!raw) {
            metrics.misses += 1;
            return null;
        }
        metrics.hits += 1;
        return JSON.parse(raw);
    } catch (error) {
        metrics.errors += 1;
        metrics.misses += 1;
        console.error("[RedisCache] get failed:", error.message);
        return null;
    }
}

export async function cacheSet(key, value, ttl = ttlSeconds()) {
    const redis = usableRedis();
    if (!redis) return false;
    try {
        await redis.set(key, JSON.stringify(value), "EX", ttl);
        metrics.writes += 1;
        return true;
    } catch (error) {
        metrics.errors += 1;
        console.error("[RedisCache] set failed:", error.message);
        return false;
    }
}

export async function cacheDel(key) {
    const redis = usableRedis();
    if (!redis) return false;
    try {
        await redis.del(key);
        return true;
    } catch (error) {
        metrics.errors += 1;
        console.error("[RedisCache] del failed:", error.message);
        return false;
    }
}

export async function acquireLock(name, ttlMs = 30000) {
    const redis = usableRedis();
    if (!redis) return "memory";
    try {
        const token = `${Date.now()}-${Math.random().toString(36).slice(2)}`;
        const result = await redis.set(CACHE_KEYS.LOCK(name), token, "PX", ttlMs, "NX");
        return result === "OK" ? token : null;
    } catch (error) {
        metrics.errors += 1;
        return "memory";
    }
}

export async function releaseLock(name, token) {
    const redis = usableRedis();
    if (!redis || !token || token === "memory") return;
    const key = CACHE_KEYS.LOCK(name);
    try {
        const script = "if redis.call('get', KEYS[1]) == ARGV[1] then return redis.call('del', KEYS[1]) else return 0 end";
        await redis.eval(script, 1, key, token);
    } catch (_) {}
}

export async function withCycleLock(name, ttlMs, fn) {
    const token = await acquireLock(name, ttlMs);
    if (!token) return { lockHeld: true };
    try {
        return await fn();
    } finally {
        await releaseLock(name, token);
    }
}

function researchCacheKeys(domain, orgId, companyName = "") {
    const keys = [];
    const org = Number(orgId || 0);
    if (domain && org) keys.push(CACHE_KEYS.RESEARCH(org, domain));
    if (domain) keys.push(CACHE_KEYS.RESEARCH_GLOBAL(domain));
    const slug = normalizeCompanyCacheSlug(companyName);
    if (slug) {
        if (org) keys.push(CACHE_KEYS.RESEARCH(org, `name:${slug}`));
        keys.push(CACHE_KEYS.RESEARCH_GLOBAL(`name:${slug}`));
    }
    return [...new Set(keys)];
}

export async function getCachedResearch(domain, orgId, companyName = "") {
    const keys = researchCacheKeys(domain, orgId, companyName);
    for (const key of keys) {
        const payload = await cacheGet(key);
        if (payload?.schemaVersion === RESEARCH_CACHE_SCHEMA && payload?.research) {
            return payload.research;
        }
    }
    return null;
}

export async function setCachedResearch(domain, research, orgId, companyName = "") {
    if (!research || (!domain && !companyName && !research.company)) return false;
    const keys = researchCacheKeys(domain, orgId, companyName || research.company || "");
    if (!keys.length) return false;
    const payload = {
        schemaVersion: RESEARCH_CACHE_SCHEMA,
        research,
        cachedAt: new Date().toISOString(),
    };
    const results = await Promise.all(keys.map((key) => cacheSet(key, payload)));
    return results.some(Boolean);
}

export async function invalidateResearch(domain, orgId) {
    if (!domain || !orgId) return false;
    return cacheDel(CACHE_KEYS.RESEARCH(orgId, domain));
}
