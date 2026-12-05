// The types of pool-host.js. Alchemy does not export its PoolHost module (the package's exports close
// "@alchemy.run/rivet/internal/*"), so this file declares the part of it that open-ship uses, with the types of the
// public modules of @alchemy.run/rivet. A path into the installed package breaks where open-ship is a dependency, because
// that package is then in the node_modules of the other project. Check these types against
// node_modules/@alchemy.run/rivet/lib/internal/PoolHost.d.ts when Alchemy changes.
import type { Cluster, ClusterShape } from "@alchemy.run/rivet/Cluster";
import type { PoolHost } from "@alchemy.run/rivet/Host";
import type { Pool, PoolProps } from "@alchemy.run/rivet/Pool";
import type { Providers } from "@alchemy.run/rivet/Providers";
import type { Input } from "alchemy/Input";
import type * as Output from "alchemy/Output";
import type { Stack } from "alchemy/Stack";
import type * as Effect from "effect/Effect";
import type * as FileSystem from "effect/FileSystem";
import type * as Layer from "effect/Layer";
import type * as Path from "effect/Path";
import type * as Redacted from "effect/Redacted";

/** The bundler plugin that gives the node bundle the classes of the pool. */
type DurableObjectsPlugin = {
	name: string;
	resolveId: (id: string) => string | null;
	load: (id: string) => string | null;
};

export interface PoolSettings extends Pick<PoolProps, "drainOnVersionUpgrade" | "actorEvictionDelay" | "actorEvictionPeriod" | "actorEvictionRate"> {
	name?: string;
	rivetkitVersion?: string;
	version?: number;
}

/** A JavaScript node program: its entry and bundler settings, run with RivetKit beside it. */
export interface BundleProgram {
	readonly main: string;
	readonly build: {
		readonly input: {
			readonly external: ReadonlyArray<string | RegExp>;
			readonly plugins: Output.Output<DurableObjectsPlugin[]>;
		};
	};
}

/** A node program that is a whole image: a build context and the Dockerfile in it. */
export interface ImageProgram {
	readonly context: Input<string>;
	readonly dockerfile: Input<string>;
}

export type NodeProgram = BundleProgram | ImageProgram;

/** What a host needs to declare the service that runs the nodes of a pool. */
export interface PoolNodes<Network> {
	readonly cluster: ClusterShape;
	readonly network: Network;
	readonly pool: Pool;
	readonly program: NodeProgram;
	readonly rivetkitVersion: string;
	readonly environment: {
		readonly RIVET_ENDPOINT: ClusterShape["endpoint"];
		readonly RIVET_TOKEN: ClusterShape["token"];
		readonly RIVET_NAMESPACE: ClusterShape["namespace"];
		readonly RIVET_POOL: Pool["name"];
		readonly RIVET_NODE_VERSION?: string;
	};
}

type NodeEnvironment<Token> = Output.ObjectExpr<
	{ RIVET_ENDPOINT: string; RIVET_TOKEN: Token; RIVET_NAMESPACE: string; RIVET_POOL: string; RIVET_NODE_VERSION?: string | undefined },
	any
>;

/** The helpers of the PoolHost module of Alchemy that open-ship calls. */
export interface AlchemyPoolHost {
	readonly makePoolLayer: typeof makePoolLayer;
	readonly bundleNodes: (
		host: string,
		id: string,
		program: BundleProgram,
	) => Effect.Effect<Output.Output<string, any>, never, FileSystem.FileSystem | Path.Path | Stack>;
	readonly nodeEnvironment: (nodes: PoolNodes<unknown>, endpoint?: Input<string>) => NodeEnvironment<string>;
	readonly secretNodeEnvironment: (nodes: PoolNodes<unknown>, endpoint?: Input<string>) => NodeEnvironment<Redacted.Redacted<string>>;
}

export declare const alchemyPoolHost: Effect.Effect<AlchemyPoolHost>;

export declare const isImageProgram: (program: NodeProgram) => program is ImageProgram;

export declare const makePoolLayer: <Network, Req>(options: {
	readonly label: string;
	readonly id: string;
	readonly settings: PoolSettings;
	readonly network: (cluster: ClusterShape) => Network | undefined;
	readonly expected: string;
	readonly nodes: (nodes: PoolNodes<Network>) => Effect.Effect<void, never, Req>;
}) => Layer.Layer<PoolHost, never, Cluster | Stack | Providers | Req>;
