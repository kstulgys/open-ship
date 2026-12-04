// The legacy record read. The step engine keeps every fact of a Run as a record of an opaque key on the pull request
// aggregate. A Run kind that moves to a saga keeps its facts in typed state. Code that still reads the old keys (an
// engine, a host tool, the dashboard, a test) reads them through `recordOf`: a reader of the moved Run kind answers its
// old keys from the new state, and the records of the aggregate answer every other key. So readers move one Run kind at
// a time, and the step engine and the sagas run side by side until the step engine goes.
import type { RuntimeContext } from "alchemy/RuntimeContext";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import type { Json } from "../runs/workflow.ts";
import type { InstanceId } from "./instance-id.ts";

/** Answers the old record keys of one Run kind from its new state. */
export interface LegacyRecordReader {
	/** A name for the log, such as `review`. */
	readonly name: string;
	/** Whether this reader answers the old record key `key`, such as `owner/repo#12/review-subscription`. */
	readonly answers: (key: string) => boolean;
	/** The value that the old record would hold: `null` for none, as a missing record reads. */
	readonly read: (instance: InstanceId, key: string) => Effect.Effect<Json, unknown, RuntimeContext>;
}

/** The readers of the Run kinds that moved to new state. A key that no reader answers reads from the aggregate records. */
export class LegacyRecords extends Context.Service<
	LegacyRecords,
	{
		/** Add the reader of a Run kind. A key that two readers answer is a defect, found when it is read. */
		readonly add: (reader: LegacyRecordReader) => void;
		/** The reader that answers `key`; `undefined` when the aggregate records answer it. */
		readonly readerOf: (key: string) => LegacyRecordReader | undefined;
	}
>()("open-ship/LegacyRecords") {}

export const legacyRecordsLive = Layer.sync(LegacyRecords, () => {
	const readers: LegacyRecordReader[] = [];
	return {
		add: (reader) => void readers.push(reader),
		readerOf(key) {
			const found = readers.filter((reader) => reader.answers(key));
			if (found.length > 1) throw new Error(`The record key ${JSON.stringify(key)} has two readers: ${found.map((r) => r.name).join(" and ")}`);
			return found[0];
		},
	};
});

/** A Layer that adds the reader that `make` builds. A Run kind that moves to a saga adds one to the Instance program. */
export const legacyReader = <E, R>(make: Effect.Effect<LegacyRecordReader, E, R>) =>
	Layer.effectDiscard(
		Effect.gen(function* () {
			const records = yield* LegacyRecords;
			records.add(yield* make);
		}),
	);
