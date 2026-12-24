import type { PolicyEntry } from "../contracts/outpost.ts";
import type { ChannelContext, TokenProblem } from "./channel.ts";

/** A token that a run needs. */
export type PolicyTokenRequest = {
  /** The repo whose outpost declares the policy, as `owner/name`. */
  repo: string;
  /** The policy's id in the outpost. */
  policy: string;
  /** The policy as the outpost declares it, such as its `scopes`. The repo's committers choose what it asks for. */
  entry: PolicyEntry;
};

/** Mints the tokens of the policies whose `provider` is the token provider's name. */
export type TokenProvider = {
  /** Mints a token. The runner asks for a new one every 30 minutes, so it must last longer than that. */
  token(request: PolicyTokenRequest): string | Promise<string>;
  /** Why `token` can't mint the token, or undefined if it can. A deploy fails if a policy has a problem. */
  checkToken?(request: PolicyTokenRequest): TokenProblem | undefined | Promise<TokenProblem | undefined>;
};

/** What a token provider's module exports. */
export type TokenProviderModule = { tokenProvider(ctx: ChannelContext): TokenProvider };

/** A token provider as the router calls it, where each call may cross to another process. */
export type RemoteTokenProvider = {
  token(request: PolicyTokenRequest): Promise<string>;
  checkToken(request: PolicyTokenRequest): Promise<TokenProblem | undefined>;
};
