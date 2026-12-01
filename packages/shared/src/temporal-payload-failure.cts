import { DefaultFailureConverter, type PayloadConverter, type ProtoFailure, type SerializationContext } from "@temporalio/common";

// The SDK can reuse a decoded Failure (including its causes) from a legacy
// activity or child. Cover those messages and stacks when emitting it again.
class EncryptedFailureConverter extends DefaultFailureConverter {
  override errorToFailure(error: unknown, converter: PayloadConverter, context?: SerializationContext): ProtoFailure {
    const failure = super.errorToFailure(error, converter, context);
    return { ...failure, cause: this.protectCause(failure.cause, converter, context) };
  }

  private protectCause(
    cause: ProtoFailure["cause"],
    converter: PayloadConverter,
    context?: SerializationContext,
  ): ProtoFailure["cause"] {
    if (!cause) return cause;
    return {
      ...cause,
      message: "Encoded failure",
      stackTrace: "",
      encodedAttributes: cause.message === "Encoded failure" && !cause.stackTrace && cause.encodedAttributes
        ? cause.encodedAttributes
        : converter.toPayload({ message: cause.message, stack_trace: cause.stackTrace }, context),
      cause: this.protectCause(cause.cause, converter, context),
    };
  }
}

export const failureConverter = new EncryptedFailureConverter({ encodeCommonAttributes: true });
