// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import {Test} from "forge-std/Test.sol";
import {IERC165} from "@openzeppelin/contracts/utils/introspection/IERC165.sol";
import {Arbitration} from "../contracts/Arbitration.sol";
import {IReceiver} from "../contracts/interfaces/IReceiver.sol";

contract Reenterer {
    Arbitration private immutable arb;
    uint256 public reentered;

    constructor(Arbitration arb_) {
        arb = arb_;
    }

    function run() external {
        arb.withdraw(payable(address(this)));
    }

    receive() external payable {
        try arb.withdraw(payable(address(this))) {
            reentered++;
        } catch {}
    }
}

contract Rejecter {}

contract ArbitrationTest is Test {
    Arbitration private arb;

    address private seller = makeAddr("seller");
    address private buyer = makeAddr("buyer");
    address private outsider = makeAddr("outsider");
    address private forwarder = makeAddr("forwarder");
    address private platform = makeAddr("platform");

    uint256 private constant ESCROW = 10 ether;
    uint256 private constant FEE = 0.001 ether;
    bytes32 private constant WORKFLOW = keccak256("workflow");
    bytes32 private constant FILE = keccak256("file");
    uint256 private constant DAY = 1 days;

    function setUp() public {
        arb = new Arbitration(forwarder, platform, FEE, true);
        vm.deal(buyer, 1000 ether);
        vm.deal(outsider, 1000 ether);
        vm.deal(seller, 1 ether);
        vm.warp(1_800_000_000);
    }

    // ------------------------------------------------------------ Helpers

    function _terms() private view returns (Arbitration.Terms memory t) {
        t.seller = seller;
        t.buyer = buyer;
        t.escrow = ESCROW;
        t.contractHash = FILE;
        t.contractURI = "ipfs://contract";
        t.legalRulesHash = FILE;
        t.legalRulesURI = "ipfs://rules";
        t.workflowId = WORKFLOW;
        t.fallbackSellerBps = 5000;
        t.maxObjections = 1;
        t.windows = Arbitration.Windows(uint32(7 * DAY), uint32(7 * DAY), uint32(2 * DAY), uint32(7 * DAY), uint32(DAY), uint32(14 * DAY));
    }

    function _signed(Arbitration.Terms memory t) private returns (uint256 id) {
        id = arb.createCase(t);
        bytes32 h = arb.getTermsHash(id);
        vm.prank(t.seller);
        arb.accept(id, h);
        vm.prank(t.buyer);
        arb.accept(id, h);
    }

    function _funded() private returns (uint256 id) {
        id = _signed(_terms());
        vm.prank(buyer);
        arb.deposit{value: ESCROW}(id);
    }

    function _requested(uint256 amount) private returns (uint256 id) {
        id = _funded();
        vm.prank(seller);
        arb.request(id, amount);
    }

    function _disputed() private returns (uint256 id) {
        id = _requested(ESCROW);
        _openDispute(id);
    }

    function _openDispute(uint256 id) private {
        vm.prank(buyer);
        arb.dispute{value: FEE}(id);
        vm.prank(seller);
        arb.joinDispute{value: FEE}(id);
    }

    function _processing() private returns (uint256 id) {
        id = _disputed();
        vm.warp(block.timestamp + 9 * DAY + 1);
        arb.requestRuling(id);
    }

    function _decided(uint256 award) private returns (uint256 id) {
        id = _processing();
        _deliver(id, award, award, award);
    }

    function _underReview(uint256 award) private returns (uint256 id) {
        id = _decided(award);
        vm.prank(buyer);
        arb.object(id, FILE, "ipfs://objection");
    }

    function _report(uint256 id, uint8 judge, uint256 answer) private view returns (Arbitration.Report memory) {
        return
            Arbitration.Report(block.chainid, address(arb), id, arb.getCase(id).round, judge, answer, FILE, "ipfs://r");
    }

    /// @dev 64 bytes, as Chainlink's production forwarder sends.
    function _metadata(bytes32 workflowId) private view returns (bytes memory) {
        return abi.encodePacked(workflowId, bytes10("arb"), address(this), bytes2(0x0001));
    }

    function _answer(uint256 id, uint8 judge, uint256 answer) private {
        bytes memory data = abi.encode(_report(id, judge, answer));
        vm.prank(forwarder);
        arb.onReport(_metadata(WORKFLOW), data);
    }

    function _deliver(uint256 id, uint256 a, uint256 b, uint256 c) private {
        _answer(id, 0, a);
        _answer(id, 1, b);
        _answer(id, 2, c);
    }

    function _expectBadReport(Arbitration.Report memory r, bytes4 err) private {
        vm.prank(forwarder);
        vm.expectRevert(err);
        arb.onReport(_metadata(WORKFLOW), abi.encode(r));
    }

    function _assertStatus(uint256 id, Arbitration.Status s) private view {
        assertEq(uint256(arb.getCase(id).status), uint256(s));
    }

    /// @dev Every wei in the contract is owed to someone, and a closed case holds nothing.
    function _assertPaidOut(uint256 id, uint256 toSeller, uint256 toBuyer, uint256 toPlatform) private view {
        _assertStatus(id, Arbitration.Status.Closed);
        assertEq(arb.credits(seller), toSeller, "seller");
        assertEq(arb.credits(buyer), toBuyer, "buyer");
        assertEq(arb.credits(platform), toPlatform, "platform");
        assertEq(address(arb).balance, toSeller + toBuyer + toPlatform, "conservation");
        assertEq(arb.getCase(id).balance, 0);
    }

    function _wrongStatus(Arbitration.Status s) private pure returns (bytes memory) {
        return abi.encodeWithSelector(Arbitration.WrongStatus.selector, s);
    }

    // -------------------------------------------------- Terms and funding

    function test_rejectsInvalidConfig() public {
        vm.expectRevert(Arbitration.InvalidConfig.selector);
        new Arbitration(address(0), platform, FEE, true);
        vm.expectRevert(Arbitration.InvalidConfig.selector);
        new Arbitration(forwarder, address(0), FEE, true);
    }

    function test_rejectsInvalidTerms() public {
        Arbitration.Terms memory t = _terms();
        t.buyer = seller;
        _expectInvalid(t);
        t = _terms();
        t.seller = address(0);
        _expectInvalid(t);
        t = _terms();
        t.escrow = 0;
        _expectInvalid(t);
        t = _terms();
        t.contractHash = 0;
        _expectInvalid(t);
        t = _terms();
        t.workflowId = 0;
        _expectInvalid(t);
        t = _terms();
        t.fallbackSellerBps = 10_001;
        _expectInvalid(t);
        t = _terms();
        t.contractURI = "";
        _expectInvalid(t);
        t = _terms();
        t.windows.reply = 0;
        _expectInvalid(t);
        t = _terms();
        t.windows.response = uint32(91 * DAY);
        _expectInvalid(t);
        t = _terms();
        t.windows.judging = uint32(8 * DAY);
        _expectInvalid(t);
    }

    function _expectInvalid(Arbitration.Terms memory t) private {
        vm.expectRevert(Arbitration.InvalidTerms.selector);
        arb.createCase(t);
    }

    function test_bothPartiesMustSignTheSameTerms() public {
        uint256 id = arb.createCase(_terms());
        bytes32 h = arb.getTermsHash(id);

        vm.prank(seller);
        vm.expectRevert(Arbitration.TermsMismatch.selector);
        arb.accept(id, bytes32(uint256(1)));

        vm.prank(outsider);
        vm.expectRevert(Arbitration.NotAuthorized.selector);
        arb.accept(id, h);

        vm.prank(seller);
        arb.accept(id, h);
        _assertStatus(id, Arbitration.Status.Pending);
        vm.prank(seller);
        vm.expectRevert(Arbitration.AlreadyAccepted.selector);
        arb.accept(id, h);

        vm.prank(buyer);
        arb.accept(id, h);
        _assertStatus(id, Arbitration.Status.Signed);
    }

    function test_eitherPartyCanDecline() public {
        uint256 id = arb.createCase(_terms());
        vm.prank(outsider);
        vm.expectRevert(Arbitration.NotAuthorized.selector);
        arb.decline(id);
        vm.prank(buyer);
        arb.decline(id);
        _assertStatus(id, Arbitration.Status.Declined);
        bytes32 h = arb.getTermsHash(id);
        vm.prank(seller);
        vm.expectRevert(_wrongStatus(Arbitration.Status.Declined));
        arb.accept(id, h);
    }

    function test_onlyBuyerFundsWithExactAmount() public {
        uint256 id = _signed(_terms());
        vm.prank(outsider);
        vm.expectRevert(Arbitration.NotAuthorized.selector);
        arb.deposit{value: ESCROW}(id);
        vm.startPrank(buyer);
        vm.expectRevert(Arbitration.InvalidAmount.selector);
        arb.deposit{value: ESCROW - 1}(id);
        vm.expectRevert(Arbitration.InvalidAmount.selector);
        arb.deposit{value: ESCROW + 1}(id);
        arb.deposit{value: ESCROW}(id);
        _assertStatus(id, Arbitration.Status.Effective);
        vm.expectRevert(_wrongStatus(Arbitration.Status.Effective));
        arb.deposit{value: ESCROW}(id);
        vm.stopPrank();
    }

    // ---------------------------------------------- Payments and requests

    function test_voluntaryPaymentsBothWays() public {
        uint256 id = _funded();
        vm.prank(buyer);
        arb.pay(id, 6 ether);
        vm.prank(seller);
        arb.pay(id, 1 ether);
        assertEq(arb.getCase(id).balance, 3 ether);
        vm.prank(outsider);
        vm.expectRevert(Arbitration.NotAuthorized.selector);
        arb.pay(id, 1);
        vm.prank(buyer);
        vm.expectRevert(Arbitration.InvalidAmount.selector);
        arb.pay(id, 4 ether);
        vm.prank(buyer);
        arb.pay(id, 3 ether);
        _assertPaidOut(id, 9 ether, 1 ether, 0);
    }

    function test_approvePartialRequest() public {
        uint256 id = _requested(4 ether);
        vm.prank(seller);
        vm.expectRevert(Arbitration.NotAuthorized.selector);
        arb.approve(id);
        vm.prank(buyer);
        arb.approve(id);
        _assertStatus(id, Arbitration.Status.Effective);
        assertEq(arb.credits(seller), 4 ether);

        vm.prank(buyer);
        arb.request(id, 6 ether);
        vm.prank(seller);
        arb.approve(id);
        _assertPaidOut(id, 4 ether, 6 ether, 0);
    }

    function test_onlyOneOpenRequest() public {
        uint256 id = _requested(1 ether);
        vm.prank(buyer);
        vm.expectRevert(_wrongStatus(Arbitration.Status.Requested));
        arb.request(id, 1 ether);
    }

    function test_requestIsCappedByBalance() public {
        uint256 id = _requested(ESCROW);
        vm.prank(buyer);
        arb.pay(id, 7 ether);
        vm.prank(buyer);
        arb.approve(id);
        _assertPaidOut(id, ESCROW, 0, 0);
    }

    function test_defaultOnlyAfterResponseWindow() public {
        uint256 id = _requested(ESCROW);
        vm.warp(block.timestamp + 7 * DAY);
        vm.expectRevert(Arbitration.TooEarly.selector);
        arb.executeDefault(id);
        vm.warp(block.timestamp + 1);
        vm.prank(buyer);
        vm.expectRevert(Arbitration.TooLate.selector);
        arb.dispute{value: FEE}(id);
        vm.prank(outsider);
        arb.executeDefault(id);
        _assertPaidOut(id, ESCROW, 0, 0);
    }

    // ------------------------------------------------------------ Dispute

    function test_onlyOtherPartyCanDisputeAndMustDepositFee() public {
        uint256 id = _requested(ESCROW);
        vm.prank(seller);
        vm.expectRevert(Arbitration.NotAuthorized.selector);
        arb.dispute{value: FEE}(id);
        vm.prank(outsider);
        vm.expectRevert(Arbitration.NotAuthorized.selector);
        arb.dispute{value: FEE}(id);
        vm.prank(buyer);
        vm.expectRevert(Arbitration.InvalidAmount.selector);
        arb.dispute(id);
        vm.warp(block.timestamp + 7 * DAY);
        vm.prank(buyer);
        arb.dispute{value: FEE}(id);
        _assertStatus(id, Arbitration.Status.FeeDue);

        vm.prank(buyer);
        vm.expectRevert(Arbitration.NotAuthorized.selector);
        arb.joinDispute{value: FEE}(id);
        vm.prank(seller);
        vm.expectRevert(Arbitration.InvalidAmount.selector);
        arb.joinDispute{value: FEE + 1}(id);
        vm.warp(block.timestamp + 7 * DAY);
        vm.prank(seller);
        arb.joinDispute{value: FEE}(id);
        // A disputed request can no longer be resolved by default.
        vm.warp(block.timestamp + 30 * DAY);
        vm.expectRevert(_wrongStatus(Arbitration.Status.Disputed));
        arb.executeDefault(id);
    }

    function test_requesterWhoSkipsFeeLosesTheRequestedAmount() public {
        uint256 id = _requested(4 ether);
        vm.prank(buyer);
        arb.dispute{value: FEE}(id);
        vm.warp(block.timestamp + 7 * DAY);
        vm.expectRevert(Arbitration.TooEarly.selector);
        arb.executeDefault(id);
        vm.warp(block.timestamp + 1);
        vm.prank(seller);
        vm.expectRevert(Arbitration.TooLate.selector);
        arb.joinDispute{value: FEE}(id);
        arb.executeDefault(id);
        // The other party gets the requested amount and its fee back. The rest stays in escrow.
        _assertStatus(id, Arbitration.Status.Effective);
        assertEq(arb.credits(buyer), 4 ether + FEE);
        assertEq(arb.getCase(id).balance, 6 ether);
        vm.prank(buyer);
        arb.pay(id, 6 ether);
        _assertPaidOut(id, 6 ether, 4 ether + FEE, 0);
    }

    function test_feesAreRefundedWhenDisputeEndsWithoutRuling() public {
        uint256 id = _requested(ESCROW);
        vm.prank(buyer);
        arb.dispute{value: FEE}(id);
        vm.prank(seller);
        arb.pay(id, ESCROW);
        _assertPaidOut(id, 0, ESCROW + FEE, 0);
    }

    function test_bothFeesAreRefundedWhenPaidDuringDispute() public {
        uint256 id = _disputed();
        vm.prank(buyer);
        arb.pay(id, ESCROW);
        _assertPaidOut(id, ESCROW + FEE, FEE, 0);
    }

    function test_evidenceThenReplyWindows() public {
        uint256 id = _disputed();
        uint256 start = block.timestamp;
        vm.prank(outsider);
        vm.expectRevert(Arbitration.NotAuthorized.selector);
        arb.submit(id, FILE, "ipfs://x");
        vm.prank(seller);
        vm.expectRevert(Arbitration.InvalidFile.selector);
        arb.submit(id, 0, "ipfs://x");

        vm.warp(start + 7 * DAY);
        vm.prank(seller);
        arb.submit(id, FILE, "ipfs://evidence");
        vm.warp(start + 7 * DAY + 1);
        vm.prank(buyer);
        arb.submit(id, FILE, "ipfs://reply");
        Arbitration.Submission[] memory s = arb.getSubmissions(id);
        assertEq(s.length, 2);
        assertFalse(s[0].isReply);
        assertTrue(s[1].isReply);
        assertEq(s[1].by, buyer);

        vm.warp(start + 9 * DAY);
        vm.expectRevert(Arbitration.TooEarly.selector);
        arb.requestRuling(id);
        vm.warp(start + 9 * DAY + 1);
        vm.prank(seller);
        vm.expectRevert(Arbitration.TooLate.selector);
        arb.submit(id, FILE, "ipfs://late");
        arb.requestRuling(id);
        _assertStatus(id, Arbitration.Status.Processing);
    }

    function test_submissionLimitsArePerPartyAndPerWindow() public {
        uint256 id = _disputed();
        vm.startPrank(seller);
        for (uint256 i = 0; i < 4; i++) arb.submit(id, FILE, "ipfs://e");
        vm.expectRevert(Arbitration.LimitReached.selector);
        arb.submit(id, FILE, "ipfs://e");
        vm.stopPrank();
        vm.prank(buyer);
        arb.submit(id, FILE, "ipfs://e");
        vm.warp(block.timestamp + 8 * DAY);
        vm.startPrank(seller);
        arb.submit(id, FILE, "ipfs://r");
        vm.expectRevert(Arbitration.LimitReached.selector);
        arb.submit(id, FILE, "ipfs://r");
        vm.stopPrank();
    }

    // -------------------------------------------------------------- Ruling

    /// @dev The refund of the second fee follows the share of the balance each party won.
    function _assertAwarded(uint256 id, uint256 award) private view {
        uint256 sellerRefund = FEE * award / ESCROW;
        _assertPaidOut(id, award + sellerRefund, ESCROW - award + FEE - sellerRefund, FEE);
    }

    function test_middleAwardOfThree() public {
        uint256 id = _processing();
        _answer(id, 2, 3 ether);
        _answer(id, 0, 10 ether);
        _assertStatus(id, Arbitration.Status.Processing);
        _answer(id, 1, 0);
        assertEq(arb.getCase(id).sellerAward, 3 ether);
        vm.warp(block.timestamp + 7 * DAY);
        vm.expectRevert(Arbitration.TooEarly.selector);
        arb.finalize(id);
        vm.warp(block.timestamp + 1);
        vm.prank(outsider);
        arb.finalize(id);
        _assertPaidOut(id, 3 ether + 0.0003 ether, 7 ether + 0.0007 ether, FEE);
    }

    function test_loserPaysTheFee() public {
        uint256 id = _decided(ESCROW);
        vm.warp(block.timestamp + 8 * DAY);
        arb.finalize(id);
        _assertPaidOut(id, ESCROW + FEE, 0, FEE);
    }

    function testFuzz_medianAndConservation(uint256 a, uint256 b, uint256 c) public {
        a = bound(a, 0, ESCROW);
        b = bound(b, 0, ESCROW);
        c = bound(c, 0, ESCROW);
        uint256 id = _processing();
        _deliver(id, a, b, c);
        uint256 m = arb.getCase(id).sellerAward;
        uint256 below = (a <= m ? 1 : 0) + (b <= m ? 1 : 0) + (c <= m ? 1 : 0);
        uint256 above = (a >= m ? 1 : 0) + (b >= m ? 1 : 0) + (c >= m ? 1 : 0);
        assertTrue(m == a || m == b || m == c);
        assertTrue(below >= 2 && above >= 2);
        vm.warp(block.timestamp + 8 * DAY);
        arb.finalize(id);
        _assertAwarded(id, m);
    }

    function testFuzz_averageOfAnyTwo(uint8 missing, uint256 a, uint256 b) public {
        missing = missing % 3;
        a = bound(a, 0, ESCROW);
        b = bound(b, 0, ESCROW);
        uint256 id = _processing();
        _answer(id, (missing + 1) % 3, a);
        _answer(id, (missing + 2) % 3, b);
        vm.expectRevert(Arbitration.TooEarly.selector);
        arb.advance(id);
        vm.warp(block.timestamp + DAY + 1);
        arb.advance(id);
        _assertStatus(id, Arbitration.Status.Decided);
        assertEq(arb.getCase(id).sellerAward, (a + b) / 2);
    }

    function test_rejectsForgedReports() public {
        uint256 id = _processing();
        bytes memory data = abi.encode(_report(id, 0, 0));

        vm.prank(outsider);
        vm.expectRevert(Arbitration.NotAuthorized.selector);
        arb.onReport(_metadata(WORKFLOW), data);

        vm.startPrank(forwarder);
        vm.expectRevert(Arbitration.NotAuthorized.selector);
        arb.onReport(_metadata(keccak256("other workflow")), data);
        vm.expectRevert(Arbitration.NotAuthorized.selector);
        arb.onReport("", data);
        vm.stopPrank();
    }

    function test_rejectsMalformedOrMisdirectedReports() public {
        uint256 id = _processing();
        bytes4 err = Arbitration.InvalidReport.selector;
        Arbitration.Report memory r = _report(id, 0, 0);
        r.chainId = block.chainid + 1;
        _expectBadReport(r, err);
        r = _report(id, 0, 0);
        r.target = outsider;
        _expectBadReport(r, err);
        r = _report(id, 0, 0);
        r.round++;
        _expectBadReport(r, err);
        r = _report(id, 0, 0);
        r.recordHash = 0;
        _expectBadReport(r, err);
        _expectBadReport(_report(id, 3, 0), err);
        _expectBadReport(_report(id, 0, ESCROW + 1), err);
    }

    function test_eachJudgeAnswersOnce() public {
        uint256 id = _processing();
        _answer(id, 0, 1 ether);
        _expectBadReport(_report(id, 0, 2 ether), Arbitration.AlreadyAnswered.selector);
        assertEq(arb.getCase(id).answers[0], 1 ether);
    }

    function test_oldAnswersCannotBeReplayed() public {
        uint256 id = _processing();
        Arbitration.Report memory old = _report(id, 0, 0);
        _deliver(id, 0, 0, 0);
        vm.prank(forwarder);
        vm.expectRevert(_wrongStatus(Arbitration.Status.Decided));
        arb.onReport(_metadata(WORKFLOW), abi.encode(old));
        vm.prank(seller);
        arb.object(id, FILE, "ipfs://o");
        _expectBadReport(old, Arbitration.InvalidReport.selector);
        _deliver(id, 1, 1, 0);
        _assertStatus(id, Arbitration.Status.Processing);
        _expectBadReport(old, Arbitration.InvalidReport.selector);
    }

    function test_retryKeepsAnswersAndAsksOnlyMissingJudges() public {
        uint256 id = _processing();
        _answer(id, 1, 4 ether);
        vm.warp(block.timestamp + DAY + 1);
        vm.recordLogs();
        arb.advance(id);
        assertEq(vm.getRecordedLogs().length, 2);
        _assertStatus(id, Arbitration.Status.Processing);
        _answer(id, 0, 2 ether);
        _answer(id, 2, 5 ether);
        assertEq(arb.getCase(id).sellerAward, 4 ether);
    }

    function test_fallbackNeedsRetriesAndTimeout() public {
        uint256 id = _processing();
        uint256 start = block.timestamp;
        vm.warp(start + 15 * DAY);
        vm.expectRevert(Arbitration.TooEarly.selector);
        arb.resolveTimeout(id);
        arb.advance(id);
        vm.warp(start + 17 * DAY);
        arb.advance(id);
        // The last retry gets its full window too.
        vm.expectRevert(Arbitration.TooEarly.selector);
        arb.resolveTimeout(id);
        vm.warp(start + 18 * DAY + 1);
        arb.resolveTimeout(id);
        _assertPaidOut(id, 5 ether + FEE, 5 ether + FEE, 0);
    }

    function test_noFallbackBeforeTimeoutOrWithTwoAnswers() public {
        uint256 id = _processing();
        uint256 start = block.timestamp;
        vm.warp(start + 2 * DAY);
        arb.advance(id);
        vm.warp(start + 4 * DAY);
        arb.advance(id);
        vm.warp(start + 14 * DAY);
        vm.expectRevert(Arbitration.TooEarly.selector);
        arb.resolveTimeout(id);
        _answer(id, 0, 0);
        _answer(id, 1, 0);
        vm.warp(start + 20 * DAY);
        vm.expectRevert(Arbitration.EnoughAnswers.selector);
        arb.resolveTimeout(id);
        arb.advance(id);
        _assertStatus(id, Arbitration.Status.Decided);
    }

    // ---------------------------------------------------------- Objection

    function test_upheldRulingIsPaidAtOnce() public {
        uint256 id = _underReview(4 ether);
        assertEq(arb.getObjections(id).length, 1);
        _deliver(id, 1, 0, 0);
        _assertAwarded(id, 4 ether);
    }

    function test_splitReviewUpholds() public {
        uint256 id = _underReview(4 ether);
        _answer(id, 0, 1);
        _answer(id, 1, 0);
        vm.warp(block.timestamp + DAY + 1);
        arb.advance(id);
        _assertAwarded(id, 4 ether);
    }

    function test_reversalLeadsToFinalSecondRuling() public {
        uint256 id = _underReview(4 ether);
        _deliver(id, 1, 0, 1);
        _deliver(id, 9 ether, 9 ether, 9 ether);
        vm.prank(seller);
        vm.expectRevert(Arbitration.LimitReached.selector);
        arb.object(id, FILE, "ipfs://again");
        // No objections left, so the award is payable immediately, and one fee is charged.
        arb.finalize(id);
        _assertAwarded(id, 9 ether);
    }

    function test_reversedAndNeverRuledAgainRefundsFees() public {
        uint256 id = _underReview(4 ether);
        _deliver(id, 1, 1, 1);
        vm.warp(block.timestamp + 2 * DAY);
        arb.advance(id);
        vm.warp(block.timestamp + 2 * DAY);
        arb.advance(id);
        vm.warp(block.timestamp + 14 * DAY);
        arb.resolveTimeout(id);
        _assertPaidOut(id, 5 ether + FEE, 5 ether + FEE, 0);
    }

    function test_objectionLimitComesFromTerms() public {
        Arbitration.Terms memory t = _terms();
        t.maxObjections = 0;
        uint256 id = _signed(t);
        vm.prank(buyer);
        arb.deposit{value: ESCROW}(id);
        vm.prank(seller);
        arb.request(id, ESCROW);
        _openDispute(id);
        vm.warp(block.timestamp + 9 * DAY + 1);
        arb.requestRuling(id);
        _deliver(id, 0, 0, 0);
        vm.prank(seller);
        vm.expectRevert(Arbitration.LimitReached.selector);
        arb.object(id, FILE, "ipfs://o");
        arb.finalize(id);
        _assertAwarded(id, 0);
    }

    function test_objectionDeadlineAndAccess() public {
        uint256 id = _decided(4 ether);
        vm.prank(outsider);
        vm.expectRevert(Arbitration.NotAuthorized.selector);
        arb.object(id, FILE, "ipfs://o");
        vm.warp(block.timestamp + 7 * DAY + 1);
        vm.prank(seller);
        vm.expectRevert(Arbitration.TooLate.selector);
        arb.object(id, FILE, "ipfs://o");
    }

    function test_rulingStandsWhenReviewNeverArrives() public {
        uint256 id = _underReview(4 ether);
        vm.warp(block.timestamp + 2 * DAY);
        arb.advance(id);
        vm.warp(block.timestamp + 2 * DAY);
        arb.advance(id);
        vm.warp(block.timestamp + 14 * DAY);
        arb.resolveTimeout(id);
        _assertAwarded(id, 4 ether);
    }

    function test_rejectsInvalidVotes() public {
        uint256 id = _underReview(4 ether);
        _expectBadReport(_report(id, 0, 2), Arbitration.InvalidReport.selector);
    }

    // --------------------------------------------------------- Settlement

    function test_settleWhileProcessing() public {
        uint256 id = _processing();
        vm.prank(seller);
        arb.proposeSettlement(id, 7 ether, 3 ether);
        vm.prank(seller);
        vm.expectRevert(Arbitration.NotAuthorized.selector);
        arb.acceptSettlement(id, 7 ether, 3 ether);
        vm.prank(outsider);
        vm.expectRevert(Arbitration.NotAuthorized.selector);
        arb.acceptSettlement(id, 7 ether, 3 ether);
        vm.prank(buyer);
        vm.expectRevert(Arbitration.SettlementMismatch.selector);
        arb.acceptSettlement(id, 6 ether, 4 ether);
        vm.prank(buyer);
        arb.acceptSettlement(id, 7 ether, 3 ether);
        _assertPaidOut(id, 7 ether + FEE, 3 ether + FEE, 0);
    }

    function test_settlementAfterRulingStillPaysOneFee() public {
        uint256 id = _decided(ESCROW);
        vm.prank(buyer);
        arb.proposeSettlement(id, 5 ether, 5 ether);
        vm.prank(seller);
        arb.acceptSettlement(id, 5 ether, 5 ether);
        _assertAwarded(id, 5 ether);
    }

    function test_offerLapsesWhenAnyJudgeAnswers() public {
        uint256 id = _processing();
        vm.prank(seller);
        arb.proposeSettlement(id, 5 ether, 5 ether);
        _answer(id, 0, 0);
        vm.prank(buyer);
        vm.expectRevert(Arbitration.SettlementMismatch.selector);
        arb.acceptSettlement(id, 5 ether, 5 ether);
    }

    function test_offerLapsesWhenBalanceChangesOrWithdrawn() public {
        uint256 id = _funded();
        vm.prank(seller);
        arb.proposeSettlement(id, 5 ether, 5 ether);
        vm.prank(buyer);
        arb.pay(id, 1 ether);
        vm.prank(buyer);
        vm.expectRevert(Arbitration.SettlementMismatch.selector);
        arb.acceptSettlement(id, 5 ether, 5 ether);

        vm.prank(seller);
        arb.proposeSettlement(id, 5 ether, 4 ether);
        vm.prank(buyer);
        vm.expectRevert(Arbitration.NotAuthorized.selector);
        arb.withdrawSettlement(id);
        vm.prank(seller);
        arb.withdrawSettlement(id);
        vm.prank(buyer);
        vm.expectRevert(Arbitration.SettlementMismatch.selector);
        arb.acceptSettlement(id, 5 ether, 4 ether);
    }

    function test_noSettlementBeforeFundingOrAfterClose() public {
        uint256 id = _signed(_terms());
        vm.prank(seller);
        vm.expectRevert(_wrongStatus(Arbitration.Status.Signed));
        arb.proposeSettlement(id, 0, 0);
        vm.startPrank(buyer);
        arb.deposit{value: ESCROW}(id);
        arb.pay(id, ESCROW);
        vm.expectRevert(_wrongStatus(Arbitration.Status.Closed));
        arb.proposeSettlement(id, 0, 0);
        vm.stopPrank();
    }

    // -------------------------------------------------------- Withdrawals

    function test_withdrawToAnyAddress() public {
        uint256 id = _funded();
        vm.prank(buyer);
        arb.pay(id, 4 ether);
        address cold = makeAddr("cold");
        vm.startPrank(seller);
        arb.withdraw(payable(cold));
        assertEq(cold.balance, 4 ether);
        vm.expectRevert(Arbitration.InvalidAmount.selector);
        arb.withdraw(payable(cold));
        vm.stopPrank();
    }

    function test_failedTransferKeepsCredit() public {
        uint256 id = _funded();
        vm.prank(buyer);
        arb.pay(id, 4 ether);
        address bad = address(new Rejecter());
        vm.prank(seller);
        vm.expectRevert(Arbitration.TransferFailed.selector);
        arb.withdraw(payable(bad));
        assertEq(arb.credits(seller), 4 ether);
    }

    function test_reentrancyGainsNothing() public {
        // Someone else's escrow is the money at risk.
        _funded();
        Reenterer attacker = new Reenterer(arb);
        Arbitration.Terms memory t = _terms();
        t.seller = address(attacker);
        uint256 id = _signed(t);
        vm.startPrank(buyer);
        arb.deposit{value: ESCROW}(id);
        arb.pay(id, 2 ether);
        vm.stopPrank();
        attacker.run();
        assertEq(attacker.reentered(), 0);
        assertEq(address(attacker).balance, 2 ether);
    }

    function test_casesDoNotShareMoney() public {
        uint256 first = _funded();
        uint256 second = _funded();
        vm.prank(buyer);
        arb.pay(first, ESCROW);
        assertEq(arb.getCase(second).balance, ESCROW);
        assertEq(address(arb).balance, arb.credits(seller) + arb.credits(buyer) + ESCROW);
    }

    function test_rejectsPlainTransfers() public {
        vm.prank(buyer);
        (bool ok,) = address(arb).call{value: 1 ether}("");
        assertFalse(ok);
    }

    // -------------------------------------------------------------- Oracle

    function test_supportsReceiverInterface() public view {
        assertTrue(arb.supportsInterface(type(IReceiver).interfaceId));
        assertTrue(arb.supportsInterface(type(IERC165).interfaceId));
        assertFalse(arb.supportsInterface(0xffffffff));
    }

    function test_demoModeSkipsWorkflowCheckOnly() public {
        arb = new Arbitration(forwarder, platform, FEE, false);
        uint256 id = _processing();
        bytes memory data = abi.encode(_report(id, 0, 0));
        vm.prank(outsider);
        vm.expectRevert(Arbitration.NotAuthorized.selector);
        arb.onReport("", data);
        vm.prank(forwarder);
        arb.onReport("", data);
        assertEq(arb.getCase(id).answered, 1);
    }

    function test_recordsStayReadableByRound() public {
        uint256 id = _underReview(4 ether);
        Arbitration.Record[3] memory r = arb.getRecords(id, 1);
        for (uint256 i = 0; i < 3; i++) {
            assertEq(r[i].fileHash, FILE);
            assertEq(r[i].uri, "ipfs://r");
        }
        assertEq(arb.getCase(id).round, 2);
        assertEq(arb.getRecords(id, 2)[0].fileHash, 0);
    }

    function test_tracksPaymentsToSeller() public {
        uint256 id = _funded();
        vm.prank(buyer);
        arb.pay(id, 3 ether);
        vm.prank(seller);
        arb.pay(id, 1 ether);
        assertEq(arb.getCase(id).paidToSeller, 3 ether);
        assertEq(arb.getCase(id).balance, 6 ether);
    }
}
