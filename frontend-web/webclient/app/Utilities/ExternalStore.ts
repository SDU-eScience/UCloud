export class ExternalStoreBase {
    private subscribers: (() => void)[] = [];

    public subscribe(subscription: () => void) {
        this.subscribers = [...this.subscribers, subscription];
        return () => {
            this.subscribers = this.subscribers.filter(s => s !== subscription);
        }
    }

    public emitChange(): void {
        for (const sub of this.subscribers) {
            sub();
        }
    }
}
