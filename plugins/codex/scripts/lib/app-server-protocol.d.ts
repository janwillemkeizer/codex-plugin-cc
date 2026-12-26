import type {
  ClientInfo,
  InitializeCapabilities,
  InitializeParams,
  InitializeResponse,
  ServerNotification
} from "../../.generated/app-server-types/index.js";
import type {
  GetAccountRateLimitsParams,
  GetAccountRateLimitsResponse,
  ThreadItem,
  ThreadStartParams as RawThreadStartParams,
  ThreadStartResponse,
  Turn,
  TurnStartParams,
  TurnStartResponse,
  UserInput
} from "../../.generated/app-server-types/v2/index.js";

export type { ClientInfo, GetAccountRateLimitsResponse, InitializeCapabilities, ThreadItem, Turn, UserInput };

export type ThreadStartParams = Omit<RawThreadStartParams, "persistExtendedHistory">;

export interface AppServerMethodMap {
  initialize: { params: InitializeParams; result: InitializeResponse };
  "account/rateLimits/read": { params: GetAccountRateLimitsParams | undefined; result: GetAccountRateLimitsResponse };
  "thread/start": { params: ThreadStartParams; result: ThreadStartResponse };
  "turn/start": { params: TurnStartParams; result: TurnStartResponse };
}

export type AppServerMethod = keyof AppServerMethodMap;
export type AppServerRequestParams<M extends AppServerMethod> = AppServerMethodMap[M]["params"];
export type AppServerResponse<M extends AppServerMethod> = AppServerMethodMap[M]["result"];
export type AppServerNotification = ServerNotification;
export type AppServerNotificationHandler = (message: AppServerNotification) => void;
