export function untrusted(text: string) {
  return `<untrusted_data>${text.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;")}</untrusted_data>`;
}

export function originalUserText(content: string) {
  return content.match(/^<untrusted_data>([\s\S]*?)<\/untrusted_data>/)?.[1]
    .replaceAll("&gt;", ">").replaceAll("&lt;", "<").replaceAll("&amp;", "&") ?? content;
}
