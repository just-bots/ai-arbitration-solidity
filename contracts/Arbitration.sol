// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import {IERC165} from "@openzeppelin/contracts/utils/introspection/IERC165.sol";
import {Math} from "@openzeppelin/contracts/utils/math/Math.sol";
import {ReentrancyGuard} from "@openzeppelin/contracts/utils/ReentrancyGuard.sol";
import {IReceiver} from "./interfaces/IReceiver.sol";

/// @title Arbitration
/// @notice Escrow with dispute resolution by independent AI judges.
/// @dev The contract has no owner, no pause and no upgrade path. Money can only move to a case's two
/// parties, plus one fixed fee when a ruling decides the case. Deadlines are enforced lazily: after a
/// deadline, anyone may send the transaction that moves the case on.
contract Arbitration is IReceiver, ReentrancyGuard {
    // ---------------------------------------------------------------- Types

    enum Status {
        None,
        Pending, // waiting for both parties to accept the terms
        Declined,
        Signed, // waiting for the buyer's deposit
        Effective, // funded
        Requested, // a payment or refund request is open
        FeeDue, // disputed; waiting for the requester to match the fee deposit
        Disputed, // evidence window, then reply window
        Processing, // waiting for the AI ruling
        Decided, // ruling delivered, objection window open
        UnderReview, // waiting for the AI review of an objection
        Closed
    }

    enum Question {
        Ruling, // how much of the balance should the seller get?
        Review // did the ruling contain a procedural or logical error?
    }

    enum CloseReason {
        FullyPaid,
        Settled,
        Awarded,
        Fallback
    }

    /// @dev All durations are in seconds.
    struct Windows {
        uint32 response; // to answer a request, and to match the fee deposit in a dispute
        uint32 evidence; // to submit evidence after a dispute
        uint32 reply; // to answer the other side's evidence
        uint32 objection; // to object to a ruling
        uint32 judging; // for all three judges to answer, before two are enough or a retry
        uint32 timeout; // wait before giving up on the judges
    }

    /// @notice Everything both parties agree to. Never changes after the case is created.
    struct Terms {
        address seller;
        address buyer;
        uint256 escrow; // wei
        bytes32 contractHash; // SHA-256 of the contract file
        string contractURI;
        bytes32 legalRulesHash; // SHA-256 of the legal rules given to the judges
        string legalRulesURI;
        bytes32 workflowId; // the only CRE workflow allowed to rule on this case
        uint16 fallbackSellerBps; // seller's share if no ruling ever arrives
        uint8 maxObjections;
        Windows windows;
    }

    struct Case {
        Status status;
        bool sellerAccepted;
        bool buyerAccepted;
        bool feesHeld; // both parties' fee deposits are in the contract
        uint8 objections;
        uint8 answered; // bit i is set once judge i has answered the current question
        uint8 retries; // for the current question
        uint32 round; // increases with every question put to the judges
        uint64 requestedAt;
        uint64 disputedAt;
        uint64 feeDueSince;
        uint64 askedAt; // first time the current question was asked
        uint64 lastAskedAt;
        uint64 decidedAt;
        address requester;
        uint256 requestAmount;
        uint256 balance; // escrow still held
        uint256 paidToSeller; // before any ruling; the rest of what left the escrow went to the buyer
        uint256 sellerAward;
        uint256[3] answers;
    }

    struct Submission {
        address by;
        uint64 at;
        bool isReply;
        bytes32 fileHash; // SHA-256
        string uri;
    }

    /// @dev Where to find, and how to check, what a judge read and answered.
    struct Record {
        bytes32 fileHash; // SHA-256
        string uri;
    }

    struct Settlement {
        address proposer;
        Status status;
        uint32 round;
        uint8 answered;
        uint256 sellerAmount;
        uint256 buyerAmount;
    }

    /// @dev Payload produced by the CRE workflow. Each judge reports separately.
    struct Report {
        uint256 chainId;
        address target;
        uint256 caseId;
        uint32 round;
        uint8 judge;
        uint256 answer; // Ruling: seller's award in wei. Review: 1 = reverse, 0 = uphold.
        bytes32 recordHash; // SHA-256 of the published prompts, tool calls and answers
        string recordURI;
    }

    // ------------------------------------------------------------ Constants

    uint8 public constant JUDGES = 3;
    uint8 private constant ALL_ANSWERED = 7; // binary 111
    uint8 public constant MIN_RETRIES = 2; // before the judges can be given up on
    uint256 public constant MAX_EVIDENCE_PER_PARTY = 4;
    uint256 public constant MAX_REPLIES_PER_PARTY = 1;
    uint256 public constant MAX_URI_LENGTH = 256;
    uint32 public constant MAX_WINDOW = 90 days;
    uint16 private constant BPS = 10_000;

    address public immutable forwarder;
    address public immutable feeRecipient;
    /// @notice Deposited by each party in a dispute. The platform keeps one; the other is refunded.
    uint256 public immutable fee;
    /// @notice False only for demos: CRE's simulation forwarder does not identify the workflow.
    bool public immutable checksWorkflow;

    // -------------------------------------------------------------- Storage

    uint256 public caseCount;
    mapping(uint256 caseId => Terms) private _terms;
    mapping(uint256 caseId => Case) private _cases;
    mapping(uint256 caseId => Submission[]) private _submissions;
    mapping(uint256 caseId => Submission[]) private _objectionFiles;
    mapping(uint256 caseId => mapping(address party => mapping(bool isReply => uint256))) private _submissionCount;
    mapping(uint256 caseId => Settlement) private _settlements;
    mapping(uint256 caseId => mapping(uint32 round => Record[JUDGES])) private _records;
    /// @notice Wei each account can withdraw.
    mapping(address account => uint256) public credits;

    // --------------------------------------------------------------- Events

    event CaseCreated(uint256 indexed caseId, address indexed seller, address indexed buyer, bytes32 termsHash);
    event TermsAccepted(uint256 indexed caseId, address indexed party);
    event CaseDeclined(uint256 indexed caseId, address indexed party);
    event CaseFunded(uint256 indexed caseId, uint256 amount);
    event Paid(uint256 indexed caseId, address indexed to, uint256 amount);
    event Requested(uint256 indexed caseId, address indexed by, uint256 amount);
    event DisputeOpened(uint256 indexed caseId, address indexed by);
    event DisputeJoined(uint256 indexed caseId, address indexed by);
    event RequestForfeited(uint256 indexed caseId, address indexed by, uint256 amount);
    event Submitted(uint256 indexed caseId, address indexed by, bool isReply, bytes32 fileHash, string uri);
    /// @dev One event per judge, so each judge gets its own oracle run.
    event JudgeAsked(uint256 indexed caseId, uint32 indexed round, uint8 indexed judge, Question question);
    event JudgeAnswered(
        uint256 indexed caseId, uint32 indexed round, uint8 indexed judge, uint256 answer, bytes32 recordHash, string recordURI
    );
    event RulingDelivered(uint256 indexed caseId, uint32 round, uint256 sellerAward);
    event ObjectionFiled(uint256 indexed caseId, address indexed by, bytes32 fileHash, string uri);
    event ReviewDelivered(uint256 indexed caseId, uint32 round, bool reversed);
    event SettlementProposed(uint256 indexed caseId, address indexed by, uint256 sellerAmount, uint256 buyerAmount);
    event SettlementWithdrawn(uint256 indexed caseId);
    event CaseClosed(uint256 indexed caseId, CloseReason reason, uint256 sellerAmount, uint256 buyerAmount);
    event Withdrawn(address indexed account, address indexed to, uint256 amount);

    // --------------------------------------------------------------- Errors

    error InvalidTerms();
    error InvalidConfig();
    error TermsMismatch();
    error WrongStatus(Status current);
    error NotAuthorized();
    error AlreadyAccepted();
    error InvalidAmount();
    error TooEarly();
    error TooLate();
    error LimitReached();
    error AlreadyAnswered();
    error EnoughAnswers();
    error InvalidFile();
    error InvalidReport();
    error SettlementMismatch();
    error TransferFailed();

    // ---------------------------------------------------------- Constructor

    constructor(address forwarder_, address feeRecipient_, uint256 fee_, bool checksWorkflow_) {
        if (forwarder_ == address(0) || feeRecipient_ == address(0)) revert InvalidConfig();
        forwarder = forwarder_;
        feeRecipient = feeRecipient_;
        fee = fee_;
        checksWorkflow = checksWorkflow_;
    }

    // ------------------------------------------------------ Terms and funding

    /// @notice Registers proposed terms. Binds nobody until both parties accept.
    function createCase(Terms calldata terms) external returns (uint256 caseId) {
        Windows calldata w = terms.windows;
        if (
            terms.seller == address(0) || terms.buyer == address(0) || terms.seller == terms.buyer
                || terms.escrow == 0 || terms.escrow > type(uint128).max || terms.contractHash == 0
                || terms.legalRulesHash == 0 || terms.fallbackSellerBps > BPS
                || (checksWorkflow && terms.workflowId == 0) || !_validURI(terms.contractURI)
                || !_validURI(terms.legalRulesURI) || !_validWindow(w.response) || !_validWindow(w.evidence)
                || !_validWindow(w.reply) || !_validWindow(w.objection) || !_validWindow(w.judging)
                || !_validWindow(w.timeout) || uint256(w.judging) * MIN_RETRIES > w.timeout
        ) revert InvalidTerms();

        caseId = ++caseCount;
        _terms[caseId] = terms;
        _cases[caseId].status = Status.Pending;
        emit CaseCreated(caseId, terms.seller, terms.buyer, keccak256(abi.encode(terms)));
    }

    /// @param termsHash Hash of the terms the party reviewed, so nobody can be tricked into other terms.
    function accept(uint256 caseId, bytes32 termsHash) external {
        Case storage c = _inStatus(caseId, Status.Pending);
        if (termsHash != keccak256(abi.encode(_terms[caseId]))) revert TermsMismatch();
        if (_isSeller(caseId)) {
            if (c.sellerAccepted) revert AlreadyAccepted();
            c.sellerAccepted = true;
        } else {
            if (c.buyerAccepted) revert AlreadyAccepted();
            c.buyerAccepted = true;
        }
        if (c.sellerAccepted && c.buyerAccepted) c.status = Status.Signed;
        emit TermsAccepted(caseId, msg.sender);
    }

    function decline(uint256 caseId) external {
        Case storage c = _inStatus(caseId, Status.Pending);
        _isSeller(caseId);
        c.status = Status.Declined;
        emit CaseDeclined(caseId, msg.sender);
    }

    /// @notice The buyer funds the case with the exact escrow amount.
    function deposit(uint256 caseId) external payable {
        Case storage c = _inStatus(caseId, Status.Signed);
        if (_isSeller(caseId)) revert NotAuthorized();
        if (msg.value != _terms[caseId].escrow) revert InvalidAmount();
        c.status = Status.Effective;
        c.balance = msg.value;
        emit CaseFunded(caseId, msg.value);
    }

    // --------------------------------------------------- Payments and requests

    /// @notice The buyer pays the seller, or the seller refunds the buyer, without being asked.
    function pay(uint256 caseId, uint256 amount) external {
        Case storage c = _cases[caseId];
        if (c.status < Status.Effective || c.status > Status.Disputed) revert WrongStatus(c.status);
        address other = _otherParty(caseId, msg.sender);
        if (amount == 0 || amount > c.balance) revert InvalidAmount();
        _pay(caseId, c, other, amount);
        if (c.balance == 0) _close(caseId, c, CloseReason.FullyPaid, 0);
    }

    /// @notice The seller asks for payment, or the buyer asks for a refund.
    function request(uint256 caseId, uint256 amount) external {
        Case storage c = _inStatus(caseId, Status.Effective);
        _isSeller(caseId);
        if (amount == 0 || amount > c.balance) revert InvalidAmount();
        c.status = Status.Requested;
        c.requester = msg.sender;
        c.requestAmount = amount;
        c.requestedAt = uint64(block.timestamp);
        emit Requested(caseId, msg.sender, amount);
    }

    function approve(uint256 caseId) external {
        Case storage c = _inStatus(caseId, Status.Requested);
        if (msg.sender != _otherParty(caseId, c.requester)) revert NotAuthorized();
        _resolveRequest(caseId, c, c.requester);
    }

    /// @notice Disputes the request. The caller deposits the fee, and the requester must then match it.
    function dispute(uint256 caseId) external payable {
        Case storage c = _inStatus(caseId, Status.Requested);
        if (msg.sender != _otherParty(caseId, c.requester)) revert NotAuthorized();
        if (msg.value != fee) revert InvalidAmount();
        if (block.timestamp > uint256(c.requestedAt) + _terms[caseId].windows.response) revert TooLate();
        c.status = Status.FeeDue;
        c.feeDueSince = uint64(block.timestamp);
        emit DisputeOpened(caseId, msg.sender);
    }

    /// @notice The requester matches the fee deposit, which starts the evidence window.
    function joinDispute(uint256 caseId) external payable {
        Case storage c = _inStatus(caseId, Status.FeeDue);
        if (msg.sender != c.requester) revert NotAuthorized();
        if (msg.value != fee) revert InvalidAmount();
        if (block.timestamp > uint256(c.feeDueSince) + _terms[caseId].windows.response) revert TooLate();
        c.status = Status.Disputed;
        c.feesHeld = true;
        c.disputedAt = uint64(block.timestamp);
        emit DisputeJoined(caseId, msg.sender);
    }

    /// @notice Anyone can resolve a request once the side that had to act has missed its deadline.
    /// @dev Not answering a request loses it. Not matching the fee also loses it: the requested amount
    /// goes to the other party, and that party's fee deposit is returned.
    function executeDefault(uint256 caseId) external {
        Case storage c = _cases[caseId];
        uint256 window = _terms[caseId].windows.response;
        if (c.status == Status.Requested) {
            if (block.timestamp <= uint256(c.requestedAt) + window) revert TooEarly();
            _resolveRequest(caseId, c, c.requester);
        } else if (c.status == Status.FeeDue) {
            if (block.timestamp <= uint256(c.feeDueSince) + window) revert TooEarly();
            address requester = c.requester;
            address winner = _otherParty(caseId, requester);
            emit RequestForfeited(caseId, requester, Math.min(c.requestAmount, c.balance));
            credits[winner] += fee;
            _resolveRequest(caseId, c, winner);
        } else {
            revert WrongStatus(c.status);
        }
    }

    // ------------------------------------------------------------- Dispute

    /// @notice Adds evidence during the evidence window, or a reply during the reply window.
    function submit(uint256 caseId, bytes32 fileHash, string calldata uri) external {
        Case storage c = _inStatus(caseId, Status.Disputed);
        _isSeller(caseId);
        if (fileHash == 0 || !_validURI(uri)) revert InvalidFile();

        Windows storage w = _terms[caseId].windows;
        uint256 evidenceEnd = uint256(c.disputedAt) + w.evidence;
        if (block.timestamp > evidenceEnd + w.reply) revert TooLate();
        bool isReply = block.timestamp > evidenceEnd;

        uint256 count = ++_submissionCount[caseId][msg.sender][isReply];
        if (count > (isReply ? MAX_REPLIES_PER_PARTY : MAX_EVIDENCE_PER_PARTY)) revert LimitReached();

        _submissions[caseId].push(Submission(msg.sender, uint64(block.timestamp), isReply, fileHash, uri));
        emit Submitted(caseId, msg.sender, isReply, fileHash, uri);
    }

    /// @notice Anyone can send the case to the AI judges once both windows have closed.
    function requestRuling(uint256 caseId) external {
        Case storage c = _inStatus(caseId, Status.Disputed);
        Windows storage w = _terms[caseId].windows;
        if (block.timestamp <= uint256(c.disputedAt) + w.evidence + w.reply) revert TooEarly();
        _ask(caseId, c, Status.Processing);
    }

    /// @notice After the judging window, anyone can move the case on: two answers are enough to decide,
    /// and with fewer the missing judges are asked again. Answers already given are kept.
    function advance(uint256 caseId) external {
        Case storage c = _awaitingJudges(caseId);
        if (block.timestamp <= uint256(c.lastAskedAt) + _terms[caseId].windows.judging) revert TooEarly();
        if (_answerCount(c) >= 2) {
            _decide(caseId, c);
        } else {
            c.lastAskedAt = uint64(block.timestamp);
            if (c.retries < type(uint8).max) c.retries++;
            _emitQuestions(caseId, c);
        }
    }

    /// @notice Objects to a ruling because of a procedural or logical error.
    function object(uint256 caseId, bytes32 fileHash, string calldata uri) external {
        Case storage c = _inStatus(caseId, Status.Decided);
        _isSeller(caseId);
        if (fileHash == 0 || !_validURI(uri)) revert InvalidFile();
        Terms storage t = _terms[caseId];
        if (c.objections >= t.maxObjections) revert LimitReached();
        if (block.timestamp > uint256(c.decidedAt) + t.windows.objection) revert TooLate();

        c.objections++;
        emit ObjectionFiled(caseId, msg.sender, fileHash, uri);
        _objectionFiles[caseId].push(Submission(msg.sender, uint64(block.timestamp), false, fileHash, uri));
        _ask(caseId, c, Status.UnderReview);
    }

    /// @notice Anyone can pay out a ruling once it can no longer be objected to.
    function finalize(uint256 caseId) external {
        Case storage c = _inStatus(caseId, Status.Decided);
        Terms storage t = _terms[caseId];
        if (c.objections < t.maxObjections && block.timestamp <= uint256(c.decidedAt) + t.windows.objection) {
            revert TooEarly();
        }
        _close(caseId, c, CloseReason.Awarded, c.sellerAward);
    }

    /// @notice Anyone can end a case whose judges never answered, after the retries and the timeout.
    /// @dev No ruling: the agreed fallback split applies. No review: the ruling stands.
    function resolveTimeout(uint256 caseId) external {
        Case storage c = _awaitingJudges(caseId);
        Terms storage t = _terms[caseId];
        if (_answerCount(c) >= 2) revert EnoughAnswers();
        if (
            c.retries < MIN_RETRIES || block.timestamp <= uint256(c.askedAt) + t.windows.timeout
                || block.timestamp <= uint256(c.lastAskedAt) + t.windows.judging
        ) revert TooEarly();
        if (c.status == Status.Processing) {
            _close(caseId, c, CloseReason.Fallback, c.balance * t.fallbackSellerBps / BPS);
        } else {
            _close(caseId, c, CloseReason.Awarded, c.sellerAward);
        }
    }

    // ---------------------------------------------------------- Settlement

    /// @notice Offers to split the whole balance. The offer lapses as soon as the case moves on.
    function proposeSettlement(uint256 caseId, uint256 sellerAmount, uint256 buyerAmount) external {
        Case storage c = _funded(caseId);
        _isSeller(caseId);
        if (sellerAmount > c.balance || buyerAmount != c.balance - sellerAmount) revert InvalidAmount();
        _settlements[caseId] = Settlement(msg.sender, c.status, c.round, c.answered, sellerAmount, buyerAmount);
        emit SettlementProposed(caseId, msg.sender, sellerAmount, buyerAmount);
    }

    function withdrawSettlement(uint256 caseId) external {
        if (_settlements[caseId].proposer != msg.sender) revert NotAuthorized();
        delete _settlements[caseId];
        emit SettlementWithdrawn(caseId);
    }

    /// @dev The amounts are repeated so a changed offer cannot be accepted by mistake.
    function acceptSettlement(uint256 caseId, uint256 sellerAmount, uint256 buyerAmount) external {
        Case storage c = _funded(caseId);
        Settlement memory s = _settlements[caseId];
        if (s.proposer == address(0)) revert SettlementMismatch();
        if (msg.sender != _otherParty(caseId, s.proposer)) revert NotAuthorized();
        if (
            s.status != c.status || s.round != c.round || s.answered != c.answered || s.sellerAmount != sellerAmount
                || s.buyerAmount != buyerAmount || sellerAmount + buyerAmount != c.balance
        ) revert SettlementMismatch();
        _close(caseId, c, CloseReason.Settled, sellerAmount);
    }

    // -------------------------------------------------------------- Oracle

    /// @inheritdoc IReceiver
    function onReport(bytes calldata metadata, bytes calldata report) external {
        if (msg.sender != forwarder) revert NotAuthorized();
        Report memory r = abi.decode(report, (Report));
        if (r.chainId != block.chainid || r.target != address(this)) revert InvalidReport();
        // Metadata starts with the 32-byte workflow ID.
        if (checksWorkflow && (metadata.length < 62 || bytes32(metadata[:32]) != _terms[r.caseId].workflowId)) {
            revert NotAuthorized();
        }

        Case storage c = _awaitingJudges(r.caseId);
        if (r.round != c.round || r.judge >= JUDGES || r.recordHash == 0) revert InvalidReport();
        if (r.answer > (c.status == Status.Processing ? c.balance : 1)) revert InvalidReport();
        uint8 bit = uint8(1 << r.judge);
        if (c.answered & bit != 0) revert AlreadyAnswered();

        c.answered |= bit;
        c.answers[r.judge] = r.answer;
        _records[r.caseId][r.round][r.judge] = Record(r.recordHash, r.recordURI);
        emit JudgeAnswered(r.caseId, r.round, r.judge, r.answer, r.recordHash, r.recordURI);
        if (c.answered == ALL_ANSWERED) _decide(r.caseId, c);
    }

    function supportsInterface(bytes4 interfaceId) external pure returns (bool) {
        return interfaceId == type(IReceiver).interfaceId || interfaceId == type(IERC165).interfaceId;
    }

    // ---------------------------------------------------------- Withdrawals

    /// @notice Sends everything owed to the caller to an address of their choice.
    function withdraw(address payable to) external nonReentrant {
        uint256 amount = credits[msg.sender];
        if (amount == 0 || to == address(0)) revert InvalidAmount();
        credits[msg.sender] = 0;
        (bool ok,) = to.call{value: amount}("");
        if (!ok) revert TransferFailed();
        emit Withdrawn(msg.sender, to, amount);
    }

    // --------------------------------------------------------------- Views

    function getTerms(uint256 caseId) external view returns (Terms memory) {
        return _terms[caseId];
    }

    function getTermsHash(uint256 caseId) external view returns (bytes32) {
        return keccak256(abi.encode(_terms[caseId]));
    }

    function getCase(uint256 caseId) external view returns (Case memory) {
        return _cases[caseId];
    }

    function getSubmissions(uint256 caseId) external view returns (Submission[] memory) {
        return _submissions[caseId];
    }

    function getObjections(uint256 caseId) external view returns (Submission[] memory) {
        return _objectionFiles[caseId];
    }

    /// @notice The three judges' published records for a round. Reviewers read the round before theirs.
    function getRecords(uint256 caseId, uint32 round) external view returns (Record[JUDGES] memory) {
        return _records[caseId][round];
    }

    function getSettlement(uint256 caseId) external view returns (Settlement memory) {
        return _settlements[caseId];
    }

    // ------------------------------------------------------------ Internal

    /// @dev Needs at least two answers. Uses the middle of three, or the average of two.
    function _decide(uint256 caseId, Case storage c) private {
        uint256[3] memory a = c.answers;
        if (c.status == Status.Processing) {
            uint256 award;
            if (c.answered == ALL_ANSWERED) {
                award = Math.max(Math.min(a[0], a[1]), Math.min(Math.max(a[0], a[1]), a[2]));
            } else {
                award = (a[0] + a[1] + a[2]) / 2; // the missing answer is zero
            }
            c.sellerAward = award;
            c.decidedAt = uint64(block.timestamp);
            c.status = Status.Decided;
            emit RulingDelivered(caseId, c.round, award);
        } else {
            bool reversed = a[0] + a[1] + a[2] >= 2;
            emit ReviewDelivered(caseId, c.round, reversed);
            if (reversed) {
                c.sellerAward = 0;
                _ask(caseId, c, Status.Processing);
            } else {
                _close(caseId, c, CloseReason.Awarded, c.sellerAward);
            }
        }
    }

    /// @dev Puts a new question to all three judges.
    function _ask(uint256 caseId, Case storage c, Status status) private {
        c.status = status;
        c.round++;
        c.answered = 0;
        c.retries = 0;
        delete c.answers;
        c.askedAt = uint64(block.timestamp);
        c.lastAskedAt = uint64(block.timestamp);
        _emitQuestions(caseId, c);
    }

    function _emitQuestions(uint256 caseId, Case storage c) private {
        Question question = c.status == Status.Processing ? Question.Ruling : Question.Review;
        for (uint8 i = 0; i < JUDGES; i++) {
            if (c.answered & uint8(1 << i) == 0) emit JudgeAsked(caseId, c.round, i, question);
        }
    }

    /// @dev Pays the open request to `to` and clears it.
    function _resolveRequest(uint256 caseId, Case storage c, address to) private {
        uint256 amount = Math.min(c.requestAmount, c.balance);
        c.requester = address(0);
        c.requestAmount = 0;
        c.status = Status.Effective;
        _pay(caseId, c, to, amount);
        if (c.balance == 0) _close(caseId, c, CloseReason.FullyPaid, 0);
    }

    function _pay(uint256 caseId, Case storage c, address to, uint256 amount) private {
        c.balance -= amount;
        if (to == _terms[caseId].seller) c.paidToSeller += amount;
        credits[to] += amount;
        emit Paid(caseId, to, amount);
    }

    /// @dev Splits what is left of the escrow and settles the fee deposits.
    function _close(uint256 caseId, Case storage c, CloseReason reason, uint256 sellerAmount) private {
        address seller = _terms[caseId].seller;
        address buyer = _terms[caseId].buyer;
        uint256 balance = c.balance;
        uint256 buyerAmount = balance - sellerAmount;
        Status status = c.status;
        c.balance = 0;
        c.status = Status.Closed;

        if (c.feesHeld) {
            c.feesHeld = false;
            // A ruling stands only in these two states. Otherwise nobody pays a fee.
            if (status == Status.Decided || status == Status.UnderReview) {
                // The platform keeps one fee. Each party gets back the share of the other that it won.
                uint256 sellerRefund = Math.mulDiv(fee, sellerAmount, balance);
                credits[feeRecipient] += fee;
                credits[seller] += sellerRefund;
                credits[buyer] += fee - sellerRefund;
            } else {
                credits[seller] += fee;
                credits[buyer] += fee;
            }
        } else if (status == Status.FeeDue) {
            // Only the party answering the request has deposited so far.
            credits[_otherParty(caseId, c.requester)] += fee;
        }
        credits[seller] += sellerAmount;
        credits[buyer] += buyerAmount;
        emit CaseClosed(caseId, reason, sellerAmount, buyerAmount);
    }

    function _answerCount(Case storage c) private view returns (uint256) {
        uint8 m = c.answered;
        return (m & 1) + ((m >> 1) & 1) + ((m >> 2) & 1);
    }

    function _awaitingJudges(uint256 caseId) private view returns (Case storage c) {
        c = _cases[caseId];
        if (c.status != Status.Processing && c.status != Status.UnderReview) revert WrongStatus(c.status);
    }

    /// @dev Reverts unless the caller is a party to the case.
    function _isSeller(uint256 caseId) private view returns (bool) {
        if (msg.sender == _terms[caseId].seller) return true;
        if (msg.sender == _terms[caseId].buyer) return false;
        revert NotAuthorized();
    }

    function _otherParty(uint256 caseId, address party) private view returns (address) {
        Terms storage t = _terms[caseId];
        if (party == t.seller) return t.buyer;
        if (party == t.buyer) return t.seller;
        revert NotAuthorized();
    }

    function _inStatus(uint256 caseId, Status expected) private view returns (Case storage c) {
        c = _cases[caseId];
        if (c.status != expected) revert WrongStatus(c.status);
    }

    function _funded(uint256 caseId) private view returns (Case storage c) {
        c = _cases[caseId];
        if (c.status < Status.Effective || c.status == Status.Closed) revert WrongStatus(c.status);
    }

    function _validURI(string calldata uri) private pure returns (bool) {
        uint256 length = bytes(uri).length;
        return length > 0 && length <= MAX_URI_LENGTH;
    }

    function _validWindow(uint32 window) private pure returns (bool) {
        return window > 0 && window <= MAX_WINDOW;
    }
}
