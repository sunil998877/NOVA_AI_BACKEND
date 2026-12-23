const CITY_TIMEZONES = [
    [/san francisco|los angeles|san diego|seattle|portland|california|washington|oregon|nevada|las vegas|\b(ca|wa|or|nv)\b|pacific/i, "America/Los_Angeles"],
    [/new york|boston|miami|atlanta|philadelphia|charlotte|orlando|tampa|newark|virginia|florida|georgia|massachusetts|pennsylvania|\b(ny|nj|ma|pa|fl|ga|nc|va|ct|dc)\b|eastern/i, "America/New_York"],
    [/chicago|dallas|houston|austin|san antonio|nashville|minneapolis|st\.?\s*louis|texas|illinois|minnesota|tennessee|wisconsin|\b(tx|il|mn|tn|wi|mo|la|ok)\b|central/i, "America/Chicago"],
    [/denver|phoenix|salt lake|albuquerque|colorado|arizona|utah|\b(co|az|ut|nm)\b|mountain/i, "America/Denver"],
    [/toronto|montreal|ottawa|ontario|quebec|\b(on|qc)\b/i, "America/Toronto"],
    [/vancouver|british columbia|\bbc\b/i, "America/Vancouver"],
    [/london|manchester|birmingham|edinburgh|glasgow|united kingdom|\b(uk|gb)\b|britain/i, "Europe/London"],
    [/paris|berlin|munich|amsterdam|madrid|rome|zurich|france|germany|netherlands|spain|italy|switzerland/i, "Europe/Berlin"],
    [/dubai|abu dhabi|uae/i, "Asia/Dubai"],
    [/singapore/i, "Asia/Singapore"],
    [/tokyo|osaka|japan/i, "Asia/Tokyo"],
    [/sydney|melbourne|brisbane|australia|\b(nsw|vic|qld|au|aus)\b/i, "Australia/Sydney"],
    [/pune|mumbai|delhi|bengaluru|bangalore|hyderabad|chennai|kolkata|patna|mohali|chandigarh|noida|gurgaon|gurugram|jaipur|ahmedabad|surat|lucknow|indore|bhopal|kochi|coimbatore|nagpur|vadodara|india|maharashtra|karnataka|bihar|punjab|haryana|gujarat|rajasthan|telangana|kerala|tamil nadu|uttar pradesh|\b(ist|ind)\b/i, "Asia/Kolkata"],
    [/\b(united states|usa|u\.s\.a\.|u\.s\.|us|america)\b/i, "America/New_York"],
    [/\b(canada|ca|can)\b/i, "America/Toronto"],
];

const PHONE_COUNTRY_TIMEZONES = {
    US: "America/New_York",
    CA: "America/Toronto",
    GB: "Europe/London",
    UK: "Europe/London",
    IE: "Europe/London",
    DE: "Europe/Berlin",
    FR: "Europe/Berlin",
    NL: "Europe/Berlin",
    ES: "Europe/Berlin",
    IT: "Europe/Berlin",
    CH: "Europe/Berlin",
    AE: "Asia/Dubai",
    SG: "Asia/Singapore",
    JP: "Asia/Tokyo",
    AU: "Australia/Sydney",
    IN: "Asia/Kolkata",
};

export function inferLeadTimezone(lead) {
    const explicit = lead?.metadata?.timezone || lead?.segment_attributes?.timezone || lead?.timezone;
    if (explicit && typeof explicit === "string") return explicit;
    const blob = [
        lead?.location,
        lead?.city,
        lead?.state,
        lead?.country,
        lead?.segment_attributes?.city,
        lead?.segment_attributes?.state,
        lead?.segment_attributes?.location,
        lead?.segment_attributes?.country,
        lead?.company,
    ].filter(Boolean).join(" ");
    for (const [pattern, tz] of CITY_TIMEZONES) {
        if (pattern.test(blob)) return tz;
    }
    const iso = String(lead?.phone_country || lead?.country || lead?.segment_attributes?.country || "").trim().toUpperCase();
    if (PHONE_COUNTRY_TIMEZONES[iso]) return PHONE_COUNTRY_TIMEZONES[iso];
    return "Asia/Kolkata";
}

export function getLeadTimezone(lead, defaultTz = "Asia/Kolkata") {
    if (!lead) return defaultTz;
    return inferLeadTimezone(lead) || defaultTz;
}

export function getCurrentHourInTimezone(timezone = "Asia/Kolkata") {
    try {
        const str = new Intl.DateTimeFormat("en-US", {
            timeZone: timezone,
            hour: "numeric",
            hour12: false,
        }).format(new Date());
        return Number(str) % 24;
    } catch {
        return new Date().getHours();
    }
}

const DEFAULT_ALLOWED_DAYS = [1, 2, 3, 4, 5];
const WEEKDAY_MAP = { Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6 };

function resolveAllowedDays(options = {}, startHour = 9, endHour = 20) {
    if (Array.isArray(options.days) && options.days.length > 0) {
        return options.days.map(Number);
    }
    const rawEnv = process.env.ASE_ALLOWED_DAYS;
    if (rawEnv && String(rawEnv).trim()) {
        const parsed = String(rawEnv)
            .split(",")
            .map((v) => Number(v.trim()))
            .filter((n) => Number.isInteger(n) && n >= 0 && n <= 6);
        if (parsed.length > 0) return parsed;
    }
    if (startHour === 0 && endHour === 24 && options.days === undefined) {
        return [0, 1, 2, 3, 4, 5, 6];
    }
    return DEFAULT_ALLOWED_DAYS;
}

export function isWithinCallingHours(lead, options = {}) {
    const startHour = Number(options.startHour ?? process.env.ASE_CALLING_HOURS_START ?? 9);
    const endHour = Number(options.endHour ?? process.env.ASE_CALLING_HOURS_END ?? 20);
    const tz = getLeadTimezone(lead, options.timezone || process.env.ASE_CALLING_TIMEZONE || "Asia/Kolkata");
    const allowedDays = resolveAllowedDays(options, startHour, endHour);
    const parts = getTzParts(new Date(), tz);

    return allowedDays.includes(parts.weekday) && parts.hour >= startHour && parts.hour < endHour;
}

export function calculateNextCallingTime(lead, options = {}) {
    const startHour = Number(options.startHour ?? process.env.ASE_CALLING_HOURS_START ?? 9);
    const endHour = Number(options.endHour ?? process.env.ASE_CALLING_HOURS_END ?? 20);
    const delaySeconds = Number(options.delaySeconds ?? process.env.ASE_AUTO_CALL_DELAY_SECONDS ?? 30);
    const tz = getLeadTimezone(lead, options.timezone || process.env.ASE_CALLING_TIMEZONE || "Asia/Kolkata");
    const allowedDays = resolveAllowedDays(options, startHour, endHour);

    const now = new Date();
    const candidateTime = new Date(now.getTime() + delaySeconds * 1000);
    const parts = getTzParts(candidateTime, tz);

    if (allowedDays.includes(parts.weekday) && parts.hour >= startHour && parts.hour < endHour) {
        return candidateTime;
    }

    let nextParts = (!allowedDays.includes(parts.weekday) || parts.hour >= endHour)
        ? addDaysParts(parts, 1)
        : { year: parts.year, month: parts.month, day: parts.day, weekday: parts.weekday };

    for (let i = 0; i < 7 && !allowedDays.includes(nextParts.weekday); i += 1) {
        nextParts = addDaysParts(nextParts, 1);
    }

    return zonedLocalTime(tz, nextParts.year, nextParts.month, nextParts.day, startHour, 0);
}

export function getHourInTimezone(date, timezone = "Asia/Kolkata") {
    try {
        const str = new Intl.DateTimeFormat("en-US", {
            timeZone: timezone,
            hour: "numeric",
            hour12: false,
        }).format(date instanceof Date ? date : new Date(date));
        return Number(str) % 24;
    } catch {
        return new Date(date).getHours();
    }
}

function getTzParts(date, timezone) {
    const formatter = new Intl.DateTimeFormat("en-US", {
        timeZone: timezone,
        weekday: "short",
        year: "numeric",
        month: "2-digit",
        day: "2-digit",
        hour: "2-digit",
        minute: "2-digit",
        hour12: false,
    });
    const parts = Object.fromEntries(formatter.formatToParts(date).map((part) => [part.type, part.value]));
    return {
        weekday: WEEKDAY_MAP[parts.weekday] ?? date.getUTCDay(),
        year: Number(parts.year),
        month: Number(parts.month),
        day: Number(parts.day),
        hour: Number(parts.hour) % 24,
        minute: Number(parts.minute),
    };
}

function zonedLocalTime(timezone, year, month, day, hour, minute) {
    const utc = Date.UTC(year, month - 1, day, hour, minute, 0);
    const asUtc = new Date(utc);
    const actual = getTzParts(asUtc, timezone);
    const desiredMinutes = hour * 60 + minute;
    const actualMinutes = actual.hour * 60 + actual.minute;
    return new Date(utc + (desiredMinutes - actualMinutes) * 60 * 1000);
}

function addDaysParts(parts, days) {
    const utc = Date.UTC(parts.year, parts.month - 1, parts.day + days, 12, 0, 0);
    const next = new Date(utc);
    return {
        year: next.getUTCFullYear(),
        month: next.getUTCMonth() + 1,
        day: next.getUTCDate(),
        weekday: next.getUTCDay(),
    };
}

function leadSlotOffset(lead) {
    const seed = Number(lead?.id || 0) + String(lead?.email || lead?.name || "").length;
    return {
        hourShift: seed % 3,
        minute: (seed * 13) % 45,
    };
}

function pickLeadHour(lead, action, options = {}) {
    const status = String(options.status || lead?.status || "").toUpperCase();
    const engagement = Number(options.engagementScore || 0);
    const opens = Number(options.emailOpens || lead?.email_opens || 0);
    const offset = leadSlotOffset(lead);

    let hour = 11;
    if (status === "QUALIFIED" || status === "CALLBACK_SCHEDULED") hour = 10;
    else if (status === "INTERESTED") hour = 10;
    else if (status === "ENGAGED" || opens >= 2 || engagement >= 50) hour = 11;
    else if (action === "WAIT") hour = 15;
    else if (action === "CALL") hour = 16;
    else hour = 14;

    hour = Math.min(18, Math.max(9, hour + offset.hourShift));
    return { hour, minute: offset.minute };
}

export function buildOptimalSendWindow(lead, options = {}) {
    const action = String(options.action || "EMAIL").toUpperCase();
    const delayHours = Math.max(0, Number(options.delayHours || 0));
    const tz = getLeadTimezone(lead, options.timezone || process.env.ASE_CALLING_TIMEZONE || "Asia/Kolkata");
    const base = new Date(Date.now() + delayHours * 3600 * 1000);
    const parts = getTzParts(base, tz);
    const slot = pickLeadHour(lead, action, options);
    let day = { year: parts.year, month: parts.month, day: parts.day };

    if (action !== "WAIT" && (parts.hour > slot.hour || (parts.hour === slot.hour && parts.minute > slot.minute))) {
        day = addDaysParts(day, 1);
    }
    if (action === "WAIT" && delayHours >= 12) {
        day = addDaysParts(day, 1);
    }

    const start = zonedLocalTime(tz, day.year, day.month, day.day, slot.hour, slot.minute);
    const spanHours = action === "CALL" ? 1 : action === "WAIT" ? 2 : 2.5;
    const end = new Date(start.getTime() + spanHours * 3600 * 1000);
    return {
        start: start.toISOString(),
        end: end.toISOString(),
        timezone: tz,
        delayHours,
        action,
        localHour: slot.hour,
        localMinute: slot.minute,
    };
}
