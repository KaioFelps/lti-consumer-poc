/**
 * Contains the base request messages according to 1EdTech Security Framework, that is
 * inherited by specific messages such as launch and deep linking requests.
 *
 * Currently, it doesn't have support for [LIS claim] and [custom parameter substitution].
 *
 * [LIS claim]: https://www.imsglobal.org/spec/lti/v1p3/#learning-information-services-lis-claim
 * [custom parameter substitution]: https://www.imsglobal.org/spec/lti/v1p3/#customproperty
 */

import { either as e, option as o } from "fp-ts";
import { pipe } from "fp-ts/lib/function.js";
import { RawCustomParameters } from "$/assignment-and-grade/custom-parameters.js";
import { AnyLtiRole, RolesHelper } from "$/core/claims/enums/roles.js";
import {
  AvailableLtiVersion,
  IntoLtiClaim,
  LTIClaimKey,
  MessageType,
  resolveClaimKey,
} from "$/core/claims/serialization.js";
import { Context } from "$/core/context.js";
import { InvalidRequestMessageError } from "$/core/errors/invalid-request-message.error.js";
import { MessageRequests } from "$/core/messages.js";
import { Platform } from "$/core/platform.js";
import { LtiTool } from "$/core/tool.js";
import { UserIdentity, UserRoles } from "$/core/user-identity.js";
import { LtiSubmittableMessage } from "$/security/lti-message.js";

/**
 * A base request message class that contains the claims that are common to all LTI request messages,
 * such as launch and deep linking requests.
 */
export abstract class LtiBaseRequestMessage<
  FormError,
  CustomRole extends string = never,
  CustomContextType = never,
> implements LtiSubmittableMessage<FormError>, IntoLtiClaim
{
  protected readonly version = AvailableLtiVersion["1p3"];
  protected roles: Readonly<UserRoles<CustomRole>> | undefined;

  /**
   * Instantiates and sanitizes the properties of this LTI request message.
   *
   * @note
   * This **might throw errors**, and it's up to the child class to catch'em
   * and transform them into a monadic error type, such as `Either`.
   */
  protected constructor(
    protected messageType: MessageType,
    protected state: string,
    protected nonce: string,
    protected tool: Readonly<LtiTool>,
    protected platform: Readonly<Platform>,
    /**
     * Data related to the user that initiated this LTI request. **Unless it is an anonymous launch,
     * this claim MUST be present**. The lack of it will be interpreted by the LTI Tool as an anonymous message.
     */
    protected userIdentity: Readonly<UserIdentity<CustomRole>> | undefined,
    protected deploymentId: string,
    fallbackUserRoles: Readonly<UserRoles<CustomRole>> | undefined,
    protected context: Context<CustomContextType> | undefined,
    /**
     * An array of user IDs which the current launching user can access as a mentor.
     *
     * See {@link https://www.imsglobal.org/spec/lti/v1p3#role-scope-mentor-claims (Core) Role-Scope Mentor claims specification}
     */

    protected mentoredScope: string[] | undefined,
    // private to force child classes to use `setPresentation` method
    private presentation: MessageRequests.Presentation | undefined,
  ) {
    const sanitizedProperties = pipe(
      e.Do,
      e.bindW("roles", () => validateAndMergeUserRoles(fallbackUserRoles, userIdentity)),
      e.chainFirstW(({ roles }) => ensureUserCanLaunchMessage(tool, roles, messageType)),
      e.getOrElseW((error) => {
        throw error;
      }),
    );

    this.roles = sanitizedProperties.roles;
  }

  /**
   * Custom claims registered to tool, resource link or other LTI entities might be merged
   * and put on this claim.
   *
   * It's **not** possible to perform variable substitution through these claims.
   *
   * @see {@link https://www.imsglobal.org/spec/lti/v1p3/#custom-properties-and-variable-substitution Custom Properties}
   */
  protected abstract mergeCustomClaims(): RawCustomParameters;

  /**
   * Sets the list of IDs from users whose data can be accessed
   * by the one performing the launch. E.g., auditors or parents that may have to see
   * statistic about their assigned students.
   */
  public setMentorScope(menteesIds: string[]) {
    this.mentoredScope = menteesIds;
  }

  public hasContext() {
    return Boolean(this.context);
  }

  public setPresentation(
    presentation: MessageRequests.IPresentation | MessageRequests.Presentation,
  ) {
    if (presentation instanceof MessageRequests.Presentation) {
      this.presentation = presentation;
      return;
    }

    this.presentation = MessageRequests.Presentation.create(presentation);
  }

  intoLtiClaim(): object {
    // stops customs claim to be {} due to this.custom being something like { foo: undefined }
    const definedOnly = ([_, value]) => typeof value !== "undefined";
    const customClaimsEntries = Object.entries(this.mergeCustomClaims()).filter(definedOnly);
    const hasCustomClaims = customClaimsEntries.length > 0;
    const resolvedCustomClaims = hasCustomClaims
      ? Object.fromEntries(customClaimsEntries)
      : undefined;

    const claims = {
      ...this.userIdentity?.intoLtiClaim(),
      [resolveClaimKey(LTIClaimKey.messageType)]: this.messageType.toString(),
      [resolveClaimKey(LTIClaimKey.version)]: this.version.toString(),
      [resolveClaimKey(LTIClaimKey.deploymentId)]: this.deploymentId,
      [resolveClaimKey(LTIClaimKey.roles)]: this.roles,
      [resolveClaimKey(LTIClaimKey.context)]: this.context?.intoLtiClaim(),
      [resolveClaimKey(LTIClaimKey.platformInstanceData)]: this.platform.instance?.intoLtiClaim(),
      [resolveClaimKey(LTIClaimKey.mentoredUsers)]: this.mentoredScope,
      [resolveClaimKey(LTIClaimKey.launchPresentation)]: this.presentation?.intoLtiClaim(),
      [resolveClaimKey(LTIClaimKey.customs)]: resolvedCustomClaims,
    };

    return claims;
  }

  // explicitly requires child classes to implement this method, as
  // the form generation is different for each message type
  public abstract intoForm(): Promise<e.Either<FormError, string>>;
}

function ensureUserCanLaunchMessage(
  tool: Readonly<LtiTool>,
  userRoles: Readonly<UserRoles<unknown>> | undefined,
  messageType: MessageType,
) {
  const resourceLinkMessage = tool.messages.find((message) => message.type === messageType);

  const userIsAllowedToLaunchMessage =
    !resourceLinkMessage?.roles ||
    resourceLinkMessage.roles.some((allowedRole) =>
      (userRoles as unknown as AnyLtiRole[])?.includes(allowedRole),
    );

  if (userIsAllowedToLaunchMessage) {
    return e.right(undefined);
  }

  const error = new InvalidRequestMessageError({
    reason: "insufficient_roles",
    description: "User does not have any of the required roles to perform this request.",
  });

  return e.left(error);
}

function validateAndMergeUserRoles<CR extends string>(
  fallbackUserRoles: Readonly<UserRoles<CR>> | undefined,
  userIdentity: Readonly<UserIdentity<CR>> | undefined,
) {
  const userRolesWithPossibleDuplicates = [
    ...(fallbackUserRoles ?? []),
    ...(userIdentity?.roles ?? []),
  ] as UserRoles<CR>;

  const userRoles = Array.from(new Set(userRolesWithPossibleDuplicates));

  const userRolesContainsAtLeastOneLtiRoleIfNotEmpty =
    userRoles.length === 0 ||
    userRoles.some((role) => o.isSome(RolesHelper.tryParseFromRoleURL(role.toString())));

  if (userRolesContainsAtLeastOneLtiRoleIfNotEmpty) {
    return e.right(userRoles as UserRoles<CR>);
  }

  // see: https://www.imsglobal.org/spec/lti/v1p3/#roles-claim
  const error = new InvalidRequestMessageError({
    reason: "insufficient_roles",
    description: "When user has roles, at least one of them must be from LTI's role vocabulary.",
  });
  return e.left(error);
}
