import { ClassProperties } from "common/src/types/class-properties.js";
import { Optional } from "common/src/types/optional.js";
import { generateUUID, UUID } from "common/src/types/uuid.js";
import { LtiBaseRequestMessage } from "$/security/messages/request-message.js";

type Args = Optional<ClassProperties<LtiLaunchData>, "id">;

export class LtiLaunchData {
  protected constructor(
    public readonly id: UUID,
    public readonly resourceLinkId: UUID,
    public readonly userId: string,
    public readonly targetLinkUrl: URL,
    public readonly presentation?: LtiBaseRequestMessage.Presentation,
  ) {}

  public static create({
    resourceLinkId,
    userId,
    presentation,
    targetLinkUrl,
    id = generateUUID(),
  }: Args) {
    return new LtiLaunchData(id, resourceLinkId, userId, targetLinkUrl, presentation);
  }
}
