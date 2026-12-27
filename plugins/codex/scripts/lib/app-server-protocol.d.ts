import type {
  ClientInfo,
  InitializeCapabilities,
  InitializeParams,
  InitializeResponse,
  ServerNotification
} from "../../.generated/app-server-types/index.js";
import type {
  ConfigReadParams,
  ConfigReadResponse,
  GetAccountParams,
  GetAccountRateLimitsParams,
  GetAccountRateLimitsResponse,
  GetAccountResponse,
  ThreadItem,
  ThreadStartParams,
  ThreadStartResponse,
  Turn,
  TurnStartParams,
  TurnStartResponse,
  UserInput
} from "../../.generated/app-server-types/v2/index.js";

export type { ClientInfo, GetAccountRateLimitsResponse, InitializeCapabilities, ThreadItem, ThreadStartParams, Turn, UserInput };

export interface AppServerMethodMap {
  initialize: { params: InitializeParams; result: InitializeResponse };
  "account/read": { params: GetAccountParams; result: GetAccountResponse };
  "account/rateLimits/read": { params: GetAccountRateLimitsParams | undefined; result: GetAccountRateLimitsResponse };
  "config/read": { params: ConfigReadParams; result: ConfigReadResponse };
  "thread/start": { params: ThreadStartParams; result: ThreadStartResponse };
  "turn/start": { params: TurnStartParams; result: TurnStartResponse };
}

export type AppServerMethod = keyof AppServerMethodMap;
export type AppServerRequestParams<M extends AppServerMethod> = AppServerMethodMap[M]["params"];
export type AppServerResponse<M extends AppServerMethod> = AppServerMethodMap[M]["result"];
export type AppServerNotification = ServerNotification;
export type AppServerNotificationHandler = (message: AppServerNotification) => void;
