export class SearchRebuildGate {
	private readers = 0;
	private rebuildRunning = false;
	private waitingRebuilds = 0;
	private waiters: (() => void)[] = [];

	async enterSearch(): Promise<() => void> {
		while (this.rebuildRunning || this.waitingRebuilds > 0) {
			await this.wait();
		}
		this.readers += 1;
		return () => {
			this.readers -= 1;
			this.notify();
		};
	}

	async enterRebuild(): Promise<() => void> {
		this.waitingRebuilds += 1;
		try {
			while (this.rebuildRunning || this.readers > 0) {
				await this.wait();
			}
			this.rebuildRunning = true;
			return () => {
				this.rebuildRunning = false;
				this.notify();
			};
		} finally {
			this.waitingRebuilds -= 1;
		}
	}

	private wait(): Promise<void> {
		return new Promise((resolve) => this.waiters.push(resolve));
	}

	private notify(): void {
		const waiters = this.waiters;
		this.waiters = [];
		for (const resolve of waiters) resolve();
	}
}
