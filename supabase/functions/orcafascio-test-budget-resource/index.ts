// Função de teste/diagnóstico desativada (auditoria 21/12/2026).
// Expunha operações na conta Orçafascio sem autorização de usuário.
Deno.serve(() => new Response(JSON.stringify({ desativado: true }), { status: 410, headers: { 'content-type': 'application/json' } }));
