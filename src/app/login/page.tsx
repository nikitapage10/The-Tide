import { redirect } from "next/navigation";
import { Plain } from "@/components/shell/Plain";
import { resolveMode } from "@/lib/server/config";
import { getAppContext } from "@/lib/server/context";
import { LoginForm } from "./LoginForm";

export const dynamic = "force-dynamic";
export const metadata = { title: "Sign in" };

export default async function LoginPage() {
  const info = resolveMode();
  if (info.mode === "setup-required") redirect("/setup");
  if (info.mode === "demo") redirect("/");
  const ctx = await getAppContext();
  if (ctx.status === "ok" && ctx.ctx.canEdit) redirect("/");
  // On Azure, sign-in is Microsoft through App Service authentication.
  if (process.env.TIDE_PG_HOST) redirect("/.auth/login/aad?post_login_redirect_uri=/");
  return (
    <Plain title="Sign in">
      <p>Sign in to edit. Viewing is open to everyone; changes need the GM account.</p>
      <LoginForm url={info.supabaseUrl} publishableKey={info.supabaseKey} />
    </Plain>
  );
}
