import { config } from "../../../package.json";
import { normalizeApiKey } from "./qianfan";
import type { OcrProvider } from "./models";

const services = {
  qianfan: { origin: "https://aip.baidubce.com", username: "Qianfan" },
  studio: {
    origin: "https://paddleocr.aistudio-app.com",
    username: "AI Studio",
  },
};
const realm = config.addonID;

type LoginManager = nsILoginManager & {
  modifyLoginAsync?(previous: nsILoginInfo, next: nsILoginInfo): Promise<void>;
  removeLoginAsync?(login: nsILoginInfo): Promise<void>;
};

async function getLogin(provider: OcrProvider) {
  const { origin, username } = services[provider];
  const matches: nsILoginInfo[] = await Services.logins.searchLoginsAsync({
    origin,
    httpRealm: realm,
  });
  return matches.find((login) => login.username === username);
}

export async function getOcrKey(provider: OcrProvider) {
  return (await getLogin(provider))?.password;
}

export async function saveOcrKey(provider: OcrProvider, key: string) {
  const { origin, username } = services[provider];
  const value = normalizeApiKey(
    provider === "studio" ? key.trim().replace(/^token\s+/iu, "") : key,
  );
  const logins: LoginManager = Services.logins;
  const existing = await getLogin(provider);
  if (!value) {
    if (!existing) return;
    if (logins.removeLoginAsync) await logins.removeLoginAsync(existing);
    else logins.removeLogin(existing);
    return;
  }
  const factory = Reflect.get(
    Components.classes,
    "@mozilla.org/login-manager/loginInfo;1",
  );
  const login: nsILoginInfo = factory.createInstance(
    Components.interfaces.nsILoginInfo,
  );
  // HTTP-auth logins require a null form action, even though the Gecko typings use string.
  Reflect.apply(login.init, login, [
    origin,
    null,
    realm,
    username,
    value,
    "",
    "",
  ]);
  if (existing) {
    if (logins.modifyLoginAsync) await logins.modifyLoginAsync(existing, login);
    else logins.modifyLogin(existing, login);
  } else {
    await logins.addLoginAsync(login);
  }
}
