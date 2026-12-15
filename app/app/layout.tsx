import { redirect } from "next/navigation";
import { cookies } from "next/headers";
import { isMfaEnrolled, loadAuthUser, requiresMfa, resolveActiveOrg } from "@/lib/auth/server";
import { DEFAULT_VISIBILITY_MODE, type VisibilityMode } from "@/lib/auth/types";
import { AuthProvider } from "@/hooks/auth/AuthProvider";
import { AppShell } from "./_components/AppShell";
import { PaineisProvider } from "@/components/paineis/PaineisProvider";
import { lerTodasLarguras } from "@/lib/paineis/grupos";
import { MfaEnrollGate } from "@/components/auth/MfaEnrollGate";
import { createAdminClient } from "@/lib/supabase/admin";
import {
  IMPERSONATE_COOKIE_NAME,
  verifyImpersonateCookie,
} from "@/lib/impersonate/cookie";
import {
  ImpersonateBanner,
  type ImpersonatingInfo,
} from "@/components/app/ImpersonateBanner";

export default async function AppLayout({ children }: { children: React.ReactNode }) {
  const user = await loadAuthUser();
  if (!user) redirect("/login");

  let activeOrg = await resolveActiveOrg(user);

  // EPIC-02: gate /app/* on completed onboarding.
  // EPIC-11: gate /app/* on org not being suspended (S-11.08).
  if (activeOrg) {
    const admin = createAdminClient();
    const { data: orgRow } = await admin
      .from("organizations")
      .select("onboarded_at, status, settings")
      .eq("id", activeOrg.orgId)
      .maybeSingle();
    if (orgRow && !orgRow.onboarded_at) redirect("/onboarding");
    if (orgRow?.status === "suspended") redirect("/account-suspended");
    // G4-02: expõe visibility_mode ao client (inbox decide visões visíveis).
    // Fonte confiável (admin client, org do cookie validado) — nunca do body.
    const mode = (orgRow?.settings as { visibility_mode?: VisibilityMode } | null)
      ?.visibility_mode;
    activeOrg = { ...activeOrg, visibility_mode: mode ?? DEFAULT_VISIBILITY_MODE };
  }

  // Read sidebar collapsed state SSR to avoid flash.
  const store = await cookies();
  const collapsed = store.get("sidebar_collapsed")?.value === "1";

  // Impersonate (S-11.07): verify cookie server-side and resolve tenant name.
  // Middleware already validates HMAC + expiry on /app/*; we re-verify here as
  // defence-in-depth and to extract the payload safely.
  let impersonating: ImpersonatingInfo | null = null;
  const impCookie = store.get(IMPERSONATE_COOKIE_NAME)?.value;
  if (impCookie) {
    const result = verifyImpersonateCookie(impCookie);
    if (result.valid && result.payload) {
      const admin = createAdminClient();
      const { data: org } = await admin
        .from("organizations")
        .select("display_name")
        .eq("id", result.payload.tenantId)
        .maybeSingle();
      if (org) {
        impersonating = {
          tenantId: result.payload.tenantId,
          tenantName: org.display_name,
          expiresAt: new Date(result.payload.exp * 1000).toISOString(),
        };
      }
    }
  }

  const enrolled = await isMfaEnrolled();
  const needsMfaGate = requiresMfa(activeOrg?.role, user.is_platform_admin);
  // Larguras das colunas redimensionáveis (menu, inbox, construtor de fluxos),
  // lidas aqui para já virem no HTML — sem a coluna pular na hidratação.
  const larguras = lerTodasLarguras((nome) => store.get(nome)?.value);
  const shell = (
    <PaineisProvider iniciais={larguras}>
      <AppShell sidebarCollapsed={collapsed}>{children}</AppShell>
    </PaineisProvider>
  );

  return (
    <AuthProvider user={user} activeOrg={activeOrg}>
      <ImpersonateBanner impersonating={impersonating} />
      {needsMfaGate ? (
        // Gate always mounted for MFA-required roles; it latches the blocking
        // decision client-side so the enroll Server Action's revalidation
        // can't tear down the recovery-codes screen mid-flow.
        //
        // Sem autenticador, a PÁGINA não é renderizada (antes ela renderizava por
        // trás do modal e o conteúdo ia no payload do RSC — o bloqueio era só
        // visual). Depois do cadastro o gate segue travado até o modal recarregar.
        <MfaEnrollGate enrolled={enrolled}>{enrolled ? shell : null}</MfaEnrollGate>
      ) : (
        shell
      )}
    </AuthProvider>
  );
}
