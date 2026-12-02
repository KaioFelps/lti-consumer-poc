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
import { InvalidVendorExtraClaimsPredicate } from "$/core/errors/invalid-vendor-extra-claims-predicate.error.js";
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
    private presentation: LtiBaseRequestMessage.Presentation | undefined,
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
    presentation: LtiBaseRequestMessage.IPresentation | LtiBaseRequestMessage.Presentation,
  ) {
    if (presentation instanceof LtiBaseRequestMessage.Presentation) {
      this.presentation = presentation;
      return;
    }

    this.presentation = LtiBaseRequestMessage.Presentation.create(presentation);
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

export namespace LtiBaseRequestMessage {
  export enum DocumentTarget {
    Frame = "frame",
    IFrame = "iframe",
    Window = "window",
  }

  export interface IPresentation {
    /**
     * The kind of browser or frame from which the user started the launch in the platform.
     */
    documentTarget?: DocumentTarget;
    /**
     * The width of the frame in which the launch's response content will be displayed.
     */
    width?: number;
    /**
     * The heigh of the frame in which the launch's response content will be displayed.
     */
    height?: number;
    /**
     * If included, the tool may redirect the user to this URL when it finishes some
     * activity or if some error occurs.
     *
     * If included, the platform must be prepared to treat the redirect by parsing an request
     * with `ReturnUrlRedirectionDetails` on the endpoint that handles this URL.
     */
    returnUrl?: URL;
    /**
     * Country, language and variant represented by a valid BCP47 tag (specified in
     * [RFC5646](https://datatracker.ietf.org/doc/html/rfc5646)).
     */
    locale?: string;
  }

  /**
   * A collection of metadata about how the platform expects the message to displayed.
   *
   * @see {@link https://www.imsglobal.org/spec/lti/v1p3/#launch-presentation-claim Launch Presentation Claim}
   */
  export class Presentation implements IntoLtiClaim, IPresentation {
    private constructor(
      public readonly documentTarget?: DocumentTarget,
      public readonly width?: number,
      public readonly height?: number,
      public readonly returnUrl?: URL,
      public readonly locale?: string,
    ) {}

    public static create(args: IPresentation) {
      return new Presentation(
        args.documentTarget,
        args.width,
        args.height,
        args.returnUrl,
        args.locale,
      );
    }

    intoLtiClaim(): object {
      return {
        document_target: this.documentTarget,
        height: this.height,
        width: this.width,
        return_url: this.returnUrl?.toString(),
        locale: this.locale,
      };
    }
  }

  type ValidClaimValue =
    | Array<ValidClaimValue>
    | { [key: string]: ValidClaimValue }
    | (string | number | boolean);

  /**
   * A collection of vendor-specific claims. A platform vendor may add extra claims, it's not recommended though.
   * In the case it decides to include extra claims, it must declare the predicate of
   * each vendor claim (it must be a full resolved and unique URL, just like LTI's predicades).
   *
   * @see {@link https://www.imsglobal.org/spec/lti/v1p3/#vendor-specific-extension-claims Vendor Specific Extension Claims}
   */
  export class VendorExtraClaims implements IntoLtiClaim {
    private constructor(
      private readonly vendorPredicade: string,
      private readonly claims: Record<string, ValidClaimValue>,
    ) {
      if (vendorPredicade.endsWith("/")) {
        this.vendorPredicade = vendorPredicade.slice(0, vendorPredicade.length - 1);
      }
    }

    /**
     * Instantiates a `VendorExtraClaims`. Note that you should not prefix your claims keys with `predicate`.
     */
    public static create(predicate: string, claims: Record<string, ValidClaimValue>) {
      const predicateIsValidUrl = pipe(
        o.tryCatch(() => new URL(predicate)),
        o.isSome,
      );

      if (!predicateIsValidUrl) {
        const error = new InvalidVendorExtraClaimsPredicate("predicate", "must_be_url");
        return e.left(error);
      }

      return e.right(new VendorExtraClaims(predicate, claims));
    }

    intoLtiClaim(): object {
      return Object.entries(this.claims).reduce((acc, [key, value]) => {
        acc[`${this.vendorPredicade}/${key}`] = value;
        return acc;
      }, {});
    }
  }
}
