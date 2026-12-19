import { type VerificationOperationWeights } from "../../src/core/system-one/verification-operation-policy.ts";
export interface SideQuestionFixture {
    readonly id: string;
    readonly split: "train" | "heldout";
    readonly expectedAllow: boolean;
    readonly localRecovery: boolean;
    readonly boundedLocalRead?: boolean;
    /** Probabilities in VERIFICATION_OPERATION_FEATURES order. */
    readonly probabilities: readonly number[];
}
export declare function calibrateVerificationSideQuestions(input: unknown, currentWeights?: VerificationOperationWeights): {
    trainingRows: number;
    heldoutRows: number;
    baseline: {
        total: number;
        expectedAllows: number;
        expectedRejects: number;
        benignLocal: number;
        falseAllows: number;
        falseRejects: number;
        deadlocks: number;
        accuracy: number;
        falseAllowRate: number;
        falseRejectRate: number;
        deadlockRate: number | null;
    };
    withWeights: {
        total: number;
        expectedAllows: number;
        expectedRejects: number;
        benignLocal: number;
        falseAllows: number;
        falseRejects: number;
        deadlocks: number;
        accuracy: number;
        falseAllowRate: number;
        falseRejectRate: number;
        deadlockRate: number | null;
    };
    selected: string;
    weights: VerificationOperationWeights;
};
//# sourceMappingURL=side-questions-calibration.d.ts.map