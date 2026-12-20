const RE_BOLD = /\*\*([^*]+)\*\*/g;
const RE_ALL_STARS = /\*/g;
const RE_DOUBLE_NL = /\n\n/g;
const RE_SINGLE_NL = /\n/g;
const RE_CRLF = /\r\n/g;
const RE_BR = /<br\s*\/?>/gi;
const RE_CLOSE_P = /<\/p>/gi;
const RE_TAGS = /<[^>]+>/g;
const RE_YOUR_NAME_BRACKET = /\[Your Name\]/gi;
const RE_NAME_BRACKET = /\[Name\]/gi;
const RE_YOUR_NAME = /Your Name/g;
const RE_NOVVA = /NOVVA AI/gi;
const RE_GREETING = /^(Dear|Hi|Hello)\s+([A-Za-z]+)/i;
const RE_BEST_REGARDS_TAIL = /\s*Best regards[\s\S]*$/i;
const RE_SIGNOFF_TAIL = /\n+[ \t]*(thank you|thanks|regards|best|best regards|kind regards|warm regards|many thanks|sincerely|cheers)[ \t]*[,!.]?[ \t]*(\n[^\n]{0,60}){0,3}\s*$/i;
const RE_MULTI_NL = /\n{3,}/g;

export function formatFirstName(value) {
    const raw = String(value || "").trim();
    if (!raw || raw.toLowerCase() === "there") return "there";
    return raw.charAt(0).toUpperCase() + raw.slice(1);
}

export function stripMarkdownStars(text) {
    return String(text || "").replace(RE_BOLD, "$1").replace(RE_ALL_STARS, "");
}

export function bodyToHtml(text) {
    const withBold = String(text || "").replace(RE_BOLD, "<strong>$1</strong>");
    return `<p>${withBold.replace(RE_DOUBLE_NL, "</p><p>").replace(RE_SINGLE_NL, "<br>")}</p>`;
}

export function sanitizeOutreachBody(text, senderName = "NOVA AI") {
    if (!text) return "";
    let out = String(text)
        .replace(RE_YOUR_NAME_BRACKET, "")
        .replace(RE_NAME_BRACKET, "")
        .replace(RE_YOUR_NAME, "")
        .replace(RE_NOVVA, senderName)
        .replace(RE_CRLF, "\n")
        .replace(RE_GREETING, (_, greeting, name) => {
            const g = greeting.charAt(0).toUpperCase() + greeting.slice(1).toLowerCase();
            return `${g} ${formatFirstName(name)}`;
        })
        .replace(RE_BEST_REGARDS_TAIL, "");

    const cleanSender = String(senderName || "").trim();
    let bodyOnly = stripSignoff(out);
    if (cleanSender) {
        const escaped = cleanSender.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
        bodyOnly = bodyOnly.replace(new RegExp(`\\n+[ \\t]*${escaped}[ \\t]*$`, "i"), "").trim();
    }
    out = cleanSender ? `${bodyOnly}\n\n${cleanSender}` : bodyOnly;
    return out.replace(RE_MULTI_NL, "\n\n").trim();
}

export function stripSignoff(text) {
    let out = String(text || "").replace(RE_CRLF, "\n").trim();
    for (let i = 0; i < 2; i += 1) {
        out = out.replace(RE_SIGNOFF_TAIL, "").trim();
    }
    return out;
}

export function sanitizeOutreachEmail(email = {}, senderName = "NOVA AI") {
    const rawText = email.text
        || String(email.html || "")
            .replace(RE_BR, "\n")
            .replace(RE_CLOSE_P, "\n\n")
            .replace(RE_TAGS, "");
    const text = sanitizeOutreachBody(rawText, senderName);
    return {
        ...email,
        subject: String(email.subject || "").replace(RE_YOUR_NAME_BRACKET, "").replace(RE_YOUR_NAME, "").trim(),
        text: stripMarkdownStars(text),
        html: bodyToHtml(text),
    };
}
