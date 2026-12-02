/**
 * Contains the implementation of LTI Resource Link Launch request, with
 * (almost) every available claim for this type of LTI message.
 *
 * Currently, it doesn't have support for [LIS claim] and [custom parameter substitution].
 *
 * [LIS claim]: https://www.imsglobal.org/spec/lti/v1p3/#learning-information-services-lis-claim
 * [custom parameter substitution]: https://www.imsglobal.org/spec/lti/v1p3/#customproperty
 */

import ejs from "ejs";
import { either as e } from "fp-ts";
import { Either } from "fp-ts/lib/Either.js";
import { pipe } from "fp-ts/lib/function.js";
import { AssignmentAndGradeServiceClaim } from "$/assignment-and-grade/claim.js";
import { LTIClaimKey, MessageType, resolveClaimKey } from "$/core/claims/serialization.js";
import { Context } from "$/core/context.js";
import { LtiResourceLink } from "$/core/resource-link.js";
import { UserIdentity, UserRoles } from "$/core/user-identity.js";
import { LtiBaseRequestMessage } from "$/security/messages/request-message.js";
import { PrepareIdTokenError, prepareIdToken } from "$/security/prepare-id-token.js";
import { InvalidRequestMessageError } from "../errors/invalid-request-message.error.js";
import { MessageRequests } from "../messages.js";
import { Platform } from "../platform.js";
import { LtiTool } from "../tool.js";

type CreateFromLtiRecordArgs<CR = never, CC = never> = {
  tool: LtiTool;
  platform: Platform;
  /**
   * This identifies the user that started the LTI Launch. **Unless it is an anonymous launch,
   * this claim MUST be present**. The lack of it will be interpreted by
   * the LTI Tool as an anonymous launch.
   *
   * In the case of an anonymous launch, the platform **should** provide a `userRoles` array.
   * If not provided, it'll fallback to an empty array.
   */
  userIdentity?: UserIdentity<CR>;
  fallbackUserRoles?: UserRoles<CR>;
  resourceLink: LtiResourceLink;
  nonce: string;
  state: string;
  context?: Context<CC>;
  /**
   * If and only if `tool` has access to any Assignment and Grade service, be sure
   * to provide an instance of {@link AssignmentAndGradeServiceClaim}.
   */
  agsClaim?: AssignmentAndGradeServiceClaim;
  /**
   * The resolved 'target_link_uri' value.
   */
  resolvedTargetLinkUrl: URL;
  /**
   * A platform may want to associate extra data to the launch request. Adding them
   * here might override custom parameters from the tool or the resource link.
   *
   * It's **not** possible to perform variable substitution through these claims.
   *
   * @see {@link https://www.imsglobal.org/spec/lti/v1p3/#custom-properties-and-variable-substitution Custom Properties}
   */
  customClaims?: Record<string, string>;
};

/**
 * @see {@link https://www.imsglobal.org/spec/lti/v1p3/#resource-link-launch-request-message Resource Link Launch Request Message}
 */
export class LTIResourceLinkLaunchRequest<
  CustomRoles extends string = never,
  CustomContextType = never,
> extends LtiBaseRequestMessage<PrepareIdTokenError, CustomRoles, CustomContextType> {
  private vendorClaims: MessageRequests.VendorExtraClaims | undefined;
  public customClaims: Record<string, string> = {};

  protected constructor(
    private resourceLink: Readonly<LtiResourceLink>,
    private resolvedTargetLinkUrl: URL,
    private agsClaim: AssignmentAndGradeServiceClaim | undefined,
    state: string,
    nonce: string,
    platform: Readonly<Platform>,
    tool: Readonly<LtiTool>,
    userIdentity: Readonly<UserIdentity<CustomRoles>> | undefined,
    context: Context<CustomContextType> | undefined,
    fallbackUserRoles?: UserRoles<CustomRoles>,
  ) {
    super(
      MessageType.resourceLink,
      state,
      nonce,
      tool,
      platform,
      userIdentity,
      resourceLink.deploymentId,
      fallbackUserRoles,
      context,
      undefined,
      undefined,
    );
  }

  protected mergeCustomClaims() {
    const relatedToolMessage = this.tool.messages.find(
      (msg) => msg.type === MessageType.resourceLink,
    );

    const resolvedCustomClaims = {
      ...(this.tool.customParameters ?? {}),
      ...(relatedToolMessage?.customParameters ?? {}),
      ...this.resourceLink.customParameters,
      ...this.customClaims,
    } satisfies Record<string, string>;

    return resolvedCustomClaims;
  }

  public static create<CustomRoles extends string = never, CustomContextType = never>({
    tool,
    nonce,
    platform,
    state,
    userIdentity,
    resourceLink,
    fallbackUserRoles,
    context,
    agsClaim,
    resolvedTargetLinkUrl,
  }: CreateFromLtiRecordArgs<CustomRoles, CustomContextType>): Either<
    InvalidRequestMessageError,
    LTIResourceLinkLaunchRequest<CustomRoles, CustomContextType>
  > {
    return pipe(
      ensureResourceLinkAndToolAreInTheSameContext(tool, resourceLink),
      e.chainW(() =>
        e.tryCatch(
          () =>
            // LtiBaseRequestMessage's constructor might throw
            new LTIResourceLinkLaunchRequest<CustomRoles, CustomContextType>(
              resourceLink,
              resolvedTargetLinkUrl,
              agsClaim,
              state,
              nonce,
              platform,
              tool,
              userIdentity,
              context,
              fallbackUserRoles,
            ),
          (error) => error as InvalidRequestMessageError,
        ),
      ),
    );
  }

  public setVendorClaims(claims: MessageRequests.VendorExtraClaims) {
    this.vendorClaims = claims;
  }

  public setContext(context: Context<CustomContextType>): Either<InvalidRequestMessageError, void> {
    if (context.id === this.resourceLink.contextId) {
      this.context = context;
      return e.right(undefined);
    }

    const resourceLinkRef = this.resourceLink.title
      ? `"${this.resourceLink.title}"`
      : `of id "${this.resourceLink.id}"`;

    const description = `The resource link ${resourceLinkRef} does not belong to the given context.`;
    const error = new InvalidRequestMessageError({ reason: "invalid_context", description });
    return e.left(error);
  }

  public intoLtiClaim(): object {
    const claims = {
      ...super.intoLtiClaim(),
      // claims specific to LTI Launch Request messages
      [resolveClaimKey(LTIClaimKey.targetLinkUri)]: this.resolvedTargetLinkUrl.toString(),
      [resolveClaimKey(LTIClaimKey.resourceLink)]: this.resourceLink.intoLtiClaim(),
      ...this.vendorClaims?.intoLtiClaim(),
      ...(this.agsClaim?.intoLtiClaim() ?? {}),
    };

    return claims;
  }

  public async intoForm() {
    return pipe(
      await prepareIdToken({
        platform: this.platform,
        claims: this.intoLtiClaim(),
        nonce: this.nonce,
        targetTool: this.tool,
      }),
      e.map((idToken) => {
        const data = {
          idToken: idToken,
          state: this.state,
          targetUrl: this.resolvedTargetLinkUrl.toString(),
        };

        return ejs.render(launchForm, data);
      }),
    );
  }
}

const launchForm = `<form id="ltiLaunchForm" name="ltiLaunchForm" action="<%= targetUrl %>" method="post">
    <input type="hidden" name="id_token" value="<%= idToken %>">
    <input type="hidden" name="state" value="<%= state %>">
</form>
<script type="text/javascript">
    const form = document.getElementById("ltiLaunchForm");
    form.submit();
</script>
`;

function ensureResourceLinkAndToolAreInTheSameContext(
  tool: Readonly<LtiTool>,
  resourceLink: Readonly<LtiResourceLink>,
) {
  if (tool.deploymentsIds.includes(resourceLink.deploymentId)) {
    return e.right(undefined);
  }

  const resourceLinkRef = resourceLink.title
    ? `"${resourceLink.title}"`
    : `of id "${resourceLink.id}"`;

  const error = new InvalidRequestMessageError({
    reason: "invalid_deployment",
    description: `Given resource link ${resourceLinkRef} does not belong to any deployment from tool "${tool.name}".`,
  });

  return e.left(error);
}
