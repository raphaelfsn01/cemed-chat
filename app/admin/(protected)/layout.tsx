import type { ReactNode } from "react";
import { cookies } from "next/headers";
import { requirePlatformAdmin } from "@/lib/auth/requirePlatformAdmin";
import { AdminShell } from "@/components/admin/AdminShell";
import { PaineisProvider } from "@/components/paineis/PaineisProvider";
import { lerTodasLarguras } from "@/lib/paineis/grupos";

export default async function ProtectedAdminLayout({ children }: { children: ReactNode }) {
  const { user } = await requirePlatformAdmin();
  // Larguras das colunas redimensionáveis (menu, inbox), lidas no servidor
  // para já virem no HTML.
  const store = await cookies();
  const larguras = lerTodasLarguras((nome) => store.get(nome)?.value);
  return (
    <PaineisProvider iniciais={larguras}>
      <AdminShell userEmail={user.email ?? ""}>{children}</AdminShell>
    </PaineisProvider>
  );
}
